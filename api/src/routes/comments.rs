//! Comments on posts, and what a post's author can do with them: pin one, or hide some.
use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::routes::notifications::{notify, notify_mentions, retract, Target};
use crate::{
    auth::{AuthUser, MaybeUser},
    content::{self, decode_cursor, encode_cursor, mentions, Variant},
    error::{AppError, AppResult},
    models::UserSummary,
    ratelimit,
    routes::{
        decisions,
        gifs::allowed_gif_url,
        media::refuse_generated,
        posts::{owned_media, UNDO_SECONDS},
    },
    state::AppState,
    words,
};

const PAGE: i64 = 30;
const MAX_BODY: usize = 2200;
/// How long a comment can be edited.
const EDIT_MINUTES: i32 = 15;
/// An edit up to this many characters is a correction, so the comment stays "typed by hand".
const SMALL_EDIT: usize = 20;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/posts/{id}/comments", get(list).post(create))
        .route("/comments/{id}/replies", get(replies))
        .route("/comments/{id}", get(one).patch(edit).delete(remove))
        .route("/comments/{id}/restore", post(undo_remove))
        .route("/comments/{id}/like", post(like).delete(unlike))
        .route("/comments/{id}/pin", post(pin).delete(unpin))
        .route("/comments/{id}/hide", post(hide).delete(show))
        .route("/me/comments", get(on_my_posts))
}

#[derive(sqlx::FromRow)]
struct CommentRow {
    id: Uuid,
    post_id: Uuid,
    parent_id: Option<Uuid>,
    body: String,
    attachment_type: Option<String>,
    attachment_url: Option<String>,
    duration_ms: Option<i32>,
    variants: sqlx::types::Json<Vec<Variant>>,
    like_count: i32,
    reply_count: i64,
    liked: bool,
    created_at: DateTime<Utc>,
    a_id: Uuid,
    a_username: String,
    a_display_name: String,
    a_avatar_url: Option<String>,
    a_is_private: bool,
    a_vouched: bool,
    a_badges: Vec<String>,
    typed_live: bool,
    reply_to_name: Option<String>,
    edited: bool,
    pinned: bool,
    liked_by_author: bool,
}

#[derive(Serialize)]
pub struct CommentView {
    id: Uuid,
    post_id: Uuid,
    parent_id: Option<Uuid>,
    body: String,
    attachment_type: Option<String>,
    attachment_url: Option<String>,
    duration_ms: Option<i32>,
    /// Smaller versions of a photo. See `MediaView::variants`.
    variants: sqlx::types::Json<Vec<Variant>>,
    like_count: i32,
    reply_count: i64,
    liked: bool,
    created_at: DateTime<Utc>,
    author: UserSummary,
    /// Typed in the app at a human pace with almost nothing pasted.
    typed_live: bool,
    /// On an answer to another reply: who wrote that one.
    reply_to_name: Option<String>,
    edited: bool,
    /// First in the list, chosen by the post's author.
    pinned: bool,
    /// The post's author liked it.
    liked_by_author: bool,
}

impl From<CommentRow> for CommentView {
    fn from(r: CommentRow) -> Self {
        CommentView {
            id: r.id,
            post_id: r.post_id,
            parent_id: r.parent_id,
            body: r.body,
            attachment_type: r.attachment_type,
            attachment_url: r.attachment_url,
            duration_ms: r.duration_ms,
            variants: r.variants,
            like_count: r.like_count,
            reply_count: r.reply_count,
            liked: r.liked,
            created_at: r.created_at,
            typed_live: r.typed_live,
            reply_to_name: r.reply_to_name,
            edited: r.edited,
            pinned: r.pinned,
            liked_by_author: r.liked_by_author,
            author: UserSummary {
                id: r.a_id,
                username: r.a_username,
                display_name: r.a_display_name,
                avatar_url: r.a_avatar_url,
                is_private: r.a_is_private,
                vouched: r.a_vouched,
                badges: r.a_badges,
            },
        }
    }
}

/// $1 is the viewer, NULL for visitors.
const COLUMNS: &str = "c.id, c.post_id, c.parent_id, c.body, c.attachment_type, c.attachment_url, c.duration_ms, c.like_count, \
       COALESCE((SELECT m.variants FROM media m WHERE m.id = c.media_id), '[]') AS variants, \
       (SELECT count(*) FROM comments r WHERE r.parent_id = c.id AND r.status = 'active' AND (r.hidden = '' OR r.author_id = $1) \
         AND r.author_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = $1 UNION ALL SELECT blocker_id FROM blocks WHERE blocked_id = $1)) AS reply_count, \
       EXISTS (SELECT 1 FROM comment_likes cl WHERE cl.comment_id = c.id AND cl.user_id = $1) AS liked, c.created_at, \
       u.id AS a_id, u.username::text AS a_username, u.display_name AS a_display_name, u.avatar_url AS a_avatar_url, u.is_private AS a_is_private, \
       (u.vouched_at IS NOT NULL) AS a_vouched, user_badges(u) AS a_badges, c.typed_live, \
       (SELECT tu.username::text FROM comments t JOIN users tu ON tu.id = t.author_id \
         WHERE t.id = c.reply_to AND t.status = 'active' AND t.hidden = '' AND tu.status = 'active' AND NOT is_blocked($1, tu.id)) AS reply_to_name, \
       c.edited_at IS NOT NULL AS edited, c.pinned_at IS NOT NULL AS pinned, \
       EXISTS (SELECT 1 FROM comment_likes cl WHERE cl.comment_id = c.id AND cl.user_id = p.author_id AND c.author_id <> p.author_id) AS liked_by_author";
const FROM: &str =
    "FROM comments c JOIN users u ON u.id = c.author_id JOIN posts p ON p.id = c.post_id";
/// Which comments the viewer ($1) gets to see. Hidden ones stay with who wrote them; the post's
/// author finds them on their own page (`on_my_posts`).
const SEEN: &str = "c.status = 'active' AND u.status = 'active' AND NOT is_blocked($1, u.id) \
     AND (c.hidden = '' OR c.author_id = $1)";

#[derive(Deserialize)]
struct CursorQ {
    cursor: Option<String>,
    /// old (default), new or top.
    #[serde(default)]
    sort: String,
}

/// A page of comments: under a post in the order that was asked for, or under a comment, where
/// oldest first reads like a conversation.
async fn fetch(
    s: &AppState,
    viewer: Option<Uuid>,
    filter: &str,
    id: Uuid,
    sort: &str,
    cursor: Option<&str>,
) -> AppResult<(Vec<CommentView>, Option<String>)> {
    let cursor = cursor.filter(|c| !c.is_empty());
    // The most liked ones have their likes in front of the cursor.
    let (likes, rest) = match cursor {
        Some(c) if sort == "top" => {
            let (n, rest) = c
                .split_once('~')
                .and_then(|(n, rest)| Some((n.parse::<i32>().ok().filter(|n| *n >= 0)?, rest)))
                .ok_or_else(|| AppError::BadRequest("Bad cursor".into()))?;
            (n, Some(rest))
        }
        c => (i32::MAX, c),
    };
    let (at, after) = match rest {
        None if sort != "new" => (DateTime::<Utc>::UNIX_EPOCH, Uuid::nil()),
        c => decode_cursor(c)?,
    };
    let (from, order) = match sort {
        "" | "old" => (
            "(c.created_at, c.id) > ($3, $4) AND $6::int IS NOT NULL",
            "c.created_at, c.id",
        ),
        "new" => (
            "(c.created_at, c.id) < ($3, $4) AND $6::int IS NOT NULL",
            "c.created_at DESC, c.id DESC",
        ),
        "top" => (
            "((-c.like_count), c.created_at, c.id) > (-$6::int, $3, $4)",
            "(-c.like_count), c.created_at, c.id",
        ),
        _ => return Err(AppError::BadRequest("Unknown order".into())),
    };
    let sql = format!(
        "SELECT {COLUMNS} {FROM} WHERE {filter} AND {SEEN} AND {from} ORDER BY {order} LIMIT $5"
    );
    let rows: Vec<CommentView> = sqlx::query_as::<_, CommentRow>(sqlx::AssertSqlSafe(sql))
        .bind(viewer)
        .bind(id)
        .bind(at)
        .bind(after)
        .bind(PAGE)
        .bind(likes)
        .fetch_all(&s.db)
        .await?
        .into_iter()
        .map(Into::into)
        .collect();
    let next = rows
        .last()
        .filter(|_| rows.len() as i64 == PAGE)
        .map(|c: &CommentView| {
            let place = encode_cursor(c.created_at, c.id);
            if sort == "top" {
                format!("{}~{place}", c.like_count)
            } else {
                place
            }
        });
    Ok((rows, next))
}

/// One comment as the viewer sees it, if they may.
async fn view(
    s: &AppState,
    viewer: Option<Uuid>,
    filter: &str,
    id: Uuid,
) -> AppResult<Option<CommentView>> {
    let sql = format!("SELECT {COLUMNS} {FROM} WHERE {filter} AND {SEEN}");
    Ok(sqlx::query_as::<_, CommentRow>(sqlx::AssertSqlSafe(sql))
        .bind(viewer)
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .map(Into::into))
}

fn gone() -> AppError {
    AppError::NotFound("That comment is gone".into())
}

/// Where a link to one comment leads: `{comment, reply}`. For a link to a reply, `comment` is the one
/// it's under.
async fn one(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let viewer = v.map(|v| v.id);
    let found = view(&s, viewer, "c.id = $2", id).await?.ok_or_else(gone)?;
    content::one(&s, viewer, found.post_id).await?;
    let (comment, reply) = match found.parent_id {
        None => (found, None),
        Some(parent) => (
            view(&s, viewer, "c.id = $2", parent)
                .await?
                .ok_or_else(gone)?,
            Some(found),
        ),
    };
    Ok(Json(json!({ "comment": comment, "reply": reply })))
}

async fn list(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(post_id): Path<Uuid>,
    Query(q): Query<CursorQ>,
) -> AppResult<Json<Value>> {
    let viewer = v.map(|v| v.id);
    content::one(&s, viewer, post_id).await?;
    let (mut items, next) = fetch(
        &s,
        viewer,
        "c.post_id = $2 AND c.parent_id IS NULL AND c.pinned_at IS NULL",
        post_id,
        &q.sort,
        q.cursor.as_deref(),
    )
    .await?;
    if q.cursor.is_none() {
        let pinned = view(
            &s,
            viewer,
            "c.post_id = $2 AND c.pinned_at IS NOT NULL",
            post_id,
        )
        .await?;
        items.splice(0..0, pinned);
    }
    Ok(Json(json!({ "items": items, "next_cursor": next })))
}

async fn replies(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(id): Path<Uuid>,
    Query(q): Query<CursorQ>,
) -> AppResult<Json<Value>> {
    let viewer = v.map(|v| v.id);
    let post_id: Uuid = sqlx::query_scalar("SELECT post_id FROM comments WHERE id = $1")
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(gone)?;
    content::one(&s, viewer, post_id).await?;
    let (items, next) = fetch(
        &s,
        viewer,
        "c.parent_id = $2",
        id,
        "old",
        q.cursor.as_deref(),
    )
    .await?;
    Ok(Json(json!({ "items": items, "next_cursor": next })))
}

#[derive(Deserialize)]
struct NewComment {
    #[serde(default)]
    body: String,
    parent_id: Option<Uuid>,
    /// The reply under `parent_id` that this one answers.
    reply_to: Option<Uuid>,
    gif_url: Option<String>,
    /// An uploaded photo or audio clip.
    media_id: Option<Uuid>,
    /// The keystroke log from the comment box (see `writing.rs`).
    #[serde(default)]
    writing: Option<Value>,
}

async fn create(
    State(s): State<AppState>,
    user: AuthUser,
    Path(post_id): Path<Uuid>,
    Json(b): Json<NewComment>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("comment:{}", user.id), 300, 3600).await?;
    let post = content::one(&s, Some(user.id), post_id).await?;
    if post.comments_disabled && post.author.id != user.id {
        return Err(AppError::Forbidden(
            "Comments are turned off for this post".into(),
        ));
    }
    let mut hidden_words = vec![];
    if post.author.id != user.id {
        let allowed: bool;
        (allowed, hidden_words) = sqlx::query_as(
            "SELECT comment_policy = 'everyone' OR EXISTS (SELECT 1 FROM follows WHERE follower_id = $2 AND followee_id = $1 AND status = 'accepted'), hidden_words \
             FROM users WHERE id = $1",
        )
        .bind(post.author.id)
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
        if !allowed {
            return Err(AppError::Forbidden(format!(
                "Only people who follow @{name} can comment",
                name = post.author.username
            )));
        }
    }
    if post.comment_cooldown > 0 && post.author.id != user.id {
        let wait: Option<f64> = sqlx::query_scalar(
            "SELECT EXTRACT(EPOCH FROM (max(created_at) + make_interval(secs => $3) - now()))::float8 \
             FROM comments WHERE post_id = $1 AND author_id = $2 AND status = 'active'",
        )
        .bind(post_id)
        .bind(user.id)
        .bind(post.comment_cooldown as f64)
        .fetch_one(&s.db)
        .await?;
        if let Some(w) = wait.filter(|w| *w > 0.0) {
            let mins = (w / 60.0).ceil() as i64;
            return Err(AppError::TooManyRequests(if mins <= 1 {
                "Slow comments are on here. You can comment again in a minute.".into()
            } else {
                format!("Slow comments are on here. You can comment again in {mins} minutes.")
            }));
        }
    }
    let body = b.body.trim().to_string();
    if body.chars().count() > MAX_BODY {
        return Err(AppError::BadRequest(format!(
            "Comments can be at most {MAX_BODY} characters"
        )));
    }
    let (mut kind, mut url, mut media_id, mut duration) = (None, None, None, None);
    if let Some(g) = b.gif_url.as_deref().filter(|g| !g.is_empty()) {
        if !allowed_gif_url(g) {
            return Err(AppError::BadRequest("That GIF can't be used".into()));
        }
        kind = Some("gif".to_string());
        url = Some(g.to_string());
    }
    if let Some(mid) = b.media_id {
        if kind.is_some() {
            return Err(AppError::BadRequest(
                "Add one attachment per comment".into(),
            ));
        }
        let m = owned_media(&s, user.id, &[mid]).await?.remove(0);
        refuse_generated(std::slice::from_ref(&m))?;
        if m.media_type == "video" {
            return Err(AppError::BadRequest(
                "Comments take photos, GIFs or audio, not videos".into(),
            ));
        }
        if m.media_type == "audio" && m.duration_ms.unwrap_or(0) > 60_000 {
            return Err(AppError::BadRequest(
                "Audio comments can be at most 1 minute".into(),
            ));
        }
        kind = Some(m.media_type.clone());
        url = Some(m.url.clone());
        media_id = Some(m.id);
        duration = m.duration_ms;
    }
    if body.is_empty() && kind.is_none() {
        return Err(AppError::BadRequest(
            "Write something or add a GIF, photo or audio".into(),
        ));
    }
    // Replies attach to the top comment, one level deep.
    let mut answered: Vec<Uuid> = vec![];
    if let Some(pid) = b.parent_id {
        // The comment and, if this answers another reply, that one too.
        let asked: Vec<Uuid> = std::iter::once(pid).chain(b.reply_to).collect();
        answered = sqlx::query_scalar(
            "SELECT author_id FROM comments WHERE post_id = $3 AND status = 'active' AND (hidden = '' OR author_id = $2) AND NOT is_blocked($2, author_id) \
               AND ((id = $1 AND parent_id IS NULL) OR (id = $4 AND parent_id = $1))",
        )
        .bind(pid)
        .bind(user.id)
        .bind(post_id)
        .bind(b.reply_to)
        .fetch_all(&s.db)
        .await?;
        if answered.len() != asked.len() {
            return Err(AppError::BadRequest(
                "You can only reply to a comment on this post".into(),
            ));
        }
        answered.sort();
        answered.dedup();
    }
    let typed_live = !body.is_empty()
        && b.writing
            .as_ref()
            .filter(|w| w.to_string().len() <= 100_000)
            .and_then(|w| crate::writing::verify(w, &body).ok())
            .is_some_and(|w| w.typed_live);
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    // Someone can still answer under their own hidden comment. That stays between them and it. A hidden
    // word comes first, so the answer stays hidden when the comment is shown again.
    let hidden: String = sqlx::query_scalar(
        "INSERT INTO comments (id, post_id, author_id, parent_id, body, attachment_type, attachment_url, media_id, duration_ms, typed_live, reply_to, hidden) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, \
           CASE WHEN $12 THEN 'words' WHEN EXISTS (SELECT 1 FROM comments WHERE id = $4 AND hidden <> '') THEN 'parent' ELSE '' END) \
         RETURNING hidden",
    )
    .bind(id)
    .bind(post_id)
    .bind(user.id)
    .bind(b.parent_id)
    .bind(&body)
    .bind(&kind)
    .bind(&url)
    .bind(media_id)
    .bind(duration)
    .bind(typed_live)
    .bind(b.parent_id.and(b.reply_to))
    .bind(words::has_any(&body, &hidden_words))
    .fetch_one(&mut *tx)
    .await?;
    let shown = hidden.is_empty();
    if shown {
        count(&mut tx, post_id, 1).await?;
    }
    tx.commit().await?;
    let target = Target {
        post: Some(post_id),
        comment: Some(id),
    };
    // Nobody hears about a comment they can't see.
    if shown {
        notify(&s, post.author.id, user.id, "comment", target).await;
        for who in answered.iter().filter(|who| **who != post.author.id) {
            notify(&s, *who, user.id, "reply", target).await;
        }
        let told: Vec<Uuid> = std::iter::once(post.author.id).chain(answered).collect();
        notify_mentions(&s, user.id, &body, target, &told).await;
    }
    let c = view(&s, Some(user.id), "c.id = $2", id)
        .await?
        .ok_or_else(gone)?;
    Ok(Json(json!(c)))
}

/// Changes how many comments a post says it has.
async fn count(db: &mut sqlx::PgConnection, post_id: Uuid, by: i64) -> AppResult<()> {
    if by != 0 {
        sqlx::query(
            "UPDATE posts SET comment_count = GREATEST(comment_count + $2, 0) WHERE id = $1",
        )
        .bind(post_id)
        .bind(by as i32)
        .execute(db)
        .await?;
    }
    Ok(())
}

/// Whether an edit only corrects something: nearly everything before and after it stayed.
fn small_edit(before: &str, after: &str) -> bool {
    let (a, b): (Vec<char>, Vec<char>) = (before.chars().collect(), after.chars().collect());
    let start = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let end = a[start..]
        .iter()
        .rev()
        .zip(b[start..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    a.len().max(b.len()) - start - end <= SMALL_EDIT
}

#[derive(Deserialize)]
struct Edit {
    body: String,
}

/// Changes the words of your own comment, for a while after posting it.
async fn edit(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Edit>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("comment:{}", user.id), 300, 3600).await?;
    let body = b.body.trim().to_string();
    if body.chars().count() > MAX_BODY {
        return Err(AppError::BadRequest(format!(
            "Comments can be at most {MAX_BODY} characters"
        )));
    }
    #[derive(sqlx::FromRow)]
    struct Old {
        post_id: Uuid,
        parent_id: Option<Uuid>,
        body: String,
        attached: bool,
        typed_live: bool,
        in_time: bool,
        hidden: String,
        post_author: Uuid,
        hidden_words: Vec<String>,
    }
    let mut tx = s.db.begin().await?;
    let old: Old = sqlx::query_as(
        "SELECT c.post_id, c.parent_id, c.body, c.attachment_type IS NOT NULL AS attached, c.typed_live, \
           c.created_at > now() - make_interval(mins => $3) AS in_time, c.hidden, p.author_id AS post_author, a.hidden_words \
         FROM comments c JOIN posts p ON p.id = c.post_id JOIN users a ON a.id = p.author_id \
         WHERE c.id = $1 AND c.author_id = $2 AND c.status = 'active' FOR UPDATE OF c",
    )
    .bind(id)
    .bind(user.id)
    .bind(EDIT_MINUTES)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(gone)?;
    content::one(&s, Some(user.id), old.post_id).await?;
    if !old.in_time {
        return Err(AppError::Forbidden(format!(
            "Comments can be edited for {EDIT_MINUTES} minutes"
        )));
    }
    if body.is_empty() && !old.attached {
        return Err(AppError::BadRequest("Write something first".into()));
    }
    if body != old.body {
        sqlx::query(
            "UPDATE comments SET body = $2, typed_live = $3, edited_at = now(), first_body = COALESCE(first_body, body) WHERE id = $1",
        )
        .bind(id)
        .bind(&body)
        .bind(old.typed_live && !body.is_empty() && small_edit(&old.body, &body))
        .execute(&mut *tx)
        .await?;
        let hide = matches!(old.hidden.as_str(), "" | "parent")
            && old.post_author != user.id
            && words::has_any(&body, &old.hidden_words);
        if hide {
            set_hidden(&mut tx, id, old.post_id, "words").await?;
        }
        tx.commit().await?;
        if old.hidden.is_empty() && !hide {
            // Only people who weren't mentioned before, or heard about it another way.
            let before = mentions(&old.body);
            let new: Vec<String> = mentions(&body)
                .into_iter()
                .filter(|m| !before.contains(m))
                .map(|m| format!("@{m}"))
                .collect();
            let told: Vec<Uuid> = sqlx::query_scalar(
                "SELECT author_id FROM comments WHERE id = $1 UNION SELECT author_id FROM posts WHERE id = $2 \
                 UNION SELECT user_id FROM notifications WHERE comment_id = $3",
            )
            .bind(old.parent_id)
            .bind(old.post_id)
            .bind(id)
            .fetch_all(&s.db)
            .await?;
            let target = Target {
                post: Some(old.post_id),
                comment: Some(id),
            };
            notify_mentions(&s, user.id, &new.join(" "), target, &told).await;
        }
    }
    let c = view(&s, Some(user.id), "c.id = $2", id)
        .await?
        .ok_or_else(gone)?;
    Ok(Json(json!(c)))
}

/// Hides a comment and its replies from everyone but the people who wrote them. One that was only
/// hidden along with the comment it answers now stays hidden without it.
async fn set_hidden(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    post_id: Uuid,
    why: &str,
) -> AppResult<()> {
    let n: i64 = sqlx::query_scalar(
        "WITH old AS (SELECT id, status, hidden FROM comments \
             WHERE (id = $1 AND hidden IN ('', 'parent')) OR (parent_id = $1 AND hidden = '') FOR UPDATE), \
           x AS (UPDATE comments c SET hidden = CASE WHEN c.id = $1 THEN $2 ELSE 'parent' END, pinned_at = NULL \
             FROM old WHERE c.id = old.id) \
         SELECT count(*) FROM old WHERE status = 'active' AND hidden = ''",
    )
    .bind(id)
    .bind(why)
    .fetch_one(&mut *db)
    .await?;
    count(db, post_id, -n).await
}

/// When two people block one another, what each wrote under the other's posts goes out of sight for
/// everyone, with the replies to it: neither of them could see it to delete it any more.
pub async fn on_block(db: &mut sqlx::PgConnection, a: Uuid, b: Uuid) -> AppResult<()> {
    let hidden: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "UPDATE comments c SET hidden = 'blocked', pinned_at = NULL FROM posts p \
         WHERE p.id = c.post_id AND c.hidden IN ('', 'parent') \
           AND ((p.author_id = $1 AND c.author_id = $2) OR (p.author_id = $2 AND c.author_id = $1)) \
         RETURNING c.id, c.post_id",
    )
    .bind(a)
    .bind(b)
    .fetch_all(&mut *db)
    .await?;
    let (ids, posts): (Vec<Uuid>, Vec<Uuid>) = hidden.into_iter().unzip();
    sqlx::query("UPDATE comments SET hidden = 'parent' WHERE hidden = '' AND parent_id = ANY($1)")
        .bind(&ids)
        .execute(&mut *db)
        .await?;
    recount(db, &posts).await
}

/// Brings back what `on_block` hid, unless the other one blocked them too.
pub async fn on_unblock(db: &mut sqlx::PgConnection, a: Uuid, b: Uuid) -> AppResult<()> {
    let back: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "UPDATE comments c SET hidden = CASE WHEN EXISTS (SELECT 1 FROM comments t WHERE t.id = c.parent_id AND t.hidden <> '') \
             THEN 'parent' ELSE '' END \
         FROM posts p WHERE p.id = c.post_id AND c.hidden = 'blocked' AND NOT is_blocked($1, $2) \
           AND ((p.author_id = $1 AND c.author_id = $2) OR (p.author_id = $2 AND c.author_id = $1)) \
         RETURNING c.id, c.post_id",
    )
    .bind(a)
    .bind(b)
    .fetch_all(&mut *db)
    .await?;
    let (ids, posts): (Vec<Uuid>, Vec<Uuid>) = back.into_iter().unzip();
    // Answers to those, also ones the same person wrote to themselves.
    sqlx::query(
        "UPDATE comments c SET hidden = '' FROM comments t \
         WHERE c.hidden = 'parent' AND c.parent_id = t.id AND t.id = ANY($1) AND t.hidden = ''",
    )
    .bind(&ids)
    .execute(&mut *db)
    .await?;
    recount(db, &posts).await
}

async fn recount(db: &mut sqlx::PgConnection, posts: &[Uuid]) -> AppResult<()> {
    sqlx::query(
        "UPDATE posts p SET comment_count = (SELECT count(*) FROM comments WHERE post_id = p.id AND status = 'active' AND hidden = '') \
         WHERE id = ANY($1)",
    )
    .bind(posts)
    .execute(db)
    .await?;
    Ok(())
}

/// A comment on one of your own posts.
struct Mine {
    post_id: Uuid,
    author: Uuid,
    parent_id: Option<Uuid>,
    hidden: String,
}

async fn on_mine(s: &AppState, user: &AuthUser, id: Uuid) -> AppResult<Mine> {
    let row: Option<(Uuid, Uuid, Option<Uuid>, String, Uuid)> = sqlx::query_as(
        "SELECT c.post_id, c.author_id, c.parent_id, c.hidden, p.author_id FROM comments c JOIN posts p ON p.id = c.post_id \
         WHERE c.id = $1 AND c.status = 'active' AND p.status = 'active' AND NOT is_blocked(p.author_id, c.author_id)",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?;
    let (post_id, author, parent_id, hidden, owner) = row.ok_or_else(gone)?;
    if owner != user.id {
        return Err(AppError::Forbidden(
            "Only the person who made the post can do that".into(),
        ));
    }
    Ok(Mine {
        post_id,
        author,
        parent_id,
        hidden,
    })
}

/// Puts a comment first under your post, in place of the one that was.
async fn pin(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let c = on_mine(&s, &user, id).await?;
    if c.parent_id.is_some() || !c.hidden.is_empty() {
        return Err(AppError::BadRequest(
            "Replies and hidden comments can't be pinned".into(),
        ));
    }
    let mut tx = s.db.begin().await?;
    // One at a time per post, or two at once would both be pinned.
    sqlx::query("SELECT 1 FROM posts WHERE id = $1 FOR UPDATE")
        .bind(c.post_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE comments SET pinned_at = NULL WHERE post_id = $1 AND pinned_at IS NOT NULL",
    )
    .bind(c.post_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE comments SET pinned_at = now() WHERE id = $1 AND status = 'active' AND hidden = ''",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "pinned": true })))
}

async fn unpin(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    on_mine(&s, &user, id).await?;
    sqlx::query("UPDATE comments SET pinned_at = NULL WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "pinned": false })))
}

async fn hide(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let c = on_mine(&s, &user, id).await?;
    if c.author == user.id {
        return Err(AppError::BadRequest(
            "You can delete your own comments, but not hide them".into(),
        ));
    }
    let mut tx = s.db.begin().await?;
    set_hidden(&mut tx, id, c.post_id, "author").await?;
    tx.commit().await?;
    Ok(Json(json!({ "hidden": true })))
}

/// Shows a hidden comment to everyone again, with the replies that were hidden along with it.
async fn show(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let c = on_mine(&s, &user, id).await?;
    let mut tx = s.db.begin().await?;
    let covered: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM comments WHERE id = $1 AND hidden <> '' AND status = 'active')",
    )
    .bind(c.parent_id)
    .fetch_one(&mut *tx)
    .await?;
    if covered {
        return Err(AppError::BadRequest(
            "This answers a hidden comment. Show that one first".into(),
        ));
    }
    let n: i64 = sqlx::query_scalar(
        "WITH x AS (UPDATE comments SET hidden = '' \
           WHERE (id = $1 AND hidden <> '') OR (parent_id = $1 AND hidden = 'parent') RETURNING status) \
         SELECT count(*) FROM x WHERE status = 'active'",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    count(&mut tx, c.post_id, n).await?;
    tx.commit().await?;
    Ok(Json(json!({ "hidden": false })))
}

#[derive(Deserialize)]
struct InboxQ {
    cursor: Option<String>,
    /// all (default), waiting (you haven't answered) or hidden.
    #[serde(default)]
    filter: String,
}

#[derive(sqlx::FromRow)]
struct InboxRow {
    #[sqlx(flatten)]
    comment: CommentRow,
    hidden: String,
    post_kind: String,
    post_text: String,
    post_thumb: Option<String>,
    comments_disabled: bool,
}

/// What other people wrote under all your posts, newest first.
async fn on_my_posts(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<InboxQ>,
) -> AppResult<Json<Value>> {
    let (at, before) = decode_cursor(q.cursor.as_deref())?;
    let filter = match q.filter.as_str() {
        "" | "all" => "c.hidden = ''",
        "waiting" => {
            "c.hidden = '' AND NOT EXISTS (SELECT 1 FROM comments m WHERE m.parent_id = COALESCE(c.parent_id, c.id) \
               AND m.author_id = $1 AND m.status = 'active' AND m.created_at > c.created_at)"
        }
        "hidden" => "c.hidden IN ('words', 'author')",
        _ => return Err(AppError::BadRequest("Unknown filter".into())),
    };
    // The newest page of each post first, so a post with very many comments is never read whole.
    let rows: Vec<InboxRow> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "WITH newest AS (SELECT x.id FROM posts p CROSS JOIN LATERAL ( \
             SELECT c.id, c.created_at FROM comments c JOIN users u ON u.id = c.author_id \
             WHERE c.post_id = p.id AND c.author_id <> $1 AND c.status = 'active' \
               AND u.status = 'active' AND NOT is_blocked($1, u.id) AND {filter} AND (c.created_at, c.id) < ($2, $3) \
             ORDER BY c.created_at DESC, c.id DESC LIMIT $4) x \
           WHERE p.author_id = $1 AND p.status = 'active' ORDER BY x.created_at DESC, x.id DESC LIMIT $4) \
         SELECT {COLUMNS}, c.hidden, p.kind AS post_kind, left(COALESCE(NULLIF(p.title, ''), p.caption), 120) AS post_text, p.comments_disabled, \
           (SELECT COALESCE(m.thumb_url, m.url) FROM post_media pm JOIN media m ON m.id = pm.media_id \
             WHERE pm.post_id = p.id ORDER BY pm.position LIMIT 1) AS post_thumb \
         {FROM} WHERE c.id IN (SELECT id FROM newest) ORDER BY c.created_at DESC, c.id DESC"
    )))
    .bind(user.id)
    .bind(at)
    .bind(before)
    .bind(PAGE)
    .fetch_all(&s.db)
    .await?;
    let next = rows
        .last()
        .filter(|_| rows.len() as i64 == PAGE)
        .map(|r| encode_cursor(r.comment.created_at, r.comment.id));
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            json!({
                "id": r.comment.id,
                "hidden": r.hidden,
                "post": { "id": r.comment.post_id, "kind": r.post_kind, "text": r.post_text, "thumb_url": r.post_thumb,
                          "comments_disabled": r.comments_disabled },
                "comment": CommentView::from(r.comment),
            })
        })
        .collect();
    Ok(Json(json!({ "items": items, "next_cursor": next })))
}

/// The comment's author, the post's author, or a moderator can remove a comment.
async fn remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let row: Option<(Uuid, Uuid, Uuid)> = sqlx::query_as(
        "SELECT c.author_id, p.author_id, p.id FROM comments c JOIN posts p ON p.id = c.post_id WHERE c.id = $1 AND c.status = 'active'",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?;
    let (author, post_author, post_id) = row.ok_or_else(gone)?;
    if user.id != author && user.id != post_author && !user.is_team() {
        return Err(AppError::Forbidden("You can't delete this comment".into()));
    }
    remove_comment(&s, id, post_id, Some(user.id)).await?;
    if user.id != author && user.id != post_author {
        decisions::record(&s, decisions::removal(author, "comment", id, user.id)).await?;
    }
    Ok(Json(json!({ "deleted": true })))
}

/// Removes a comment and its replies, and fixes the post's comment count. `by` can undo it for
/// a moment; without `by` (a moderator's decision) nobody can.
pub async fn remove_comment(
    s: &AppState,
    id: Uuid,
    post_id: Uuid,
    by: Option<Uuid>,
) -> AppResult<()> {
    let mut tx = s.db.begin().await?;
    if by.is_none() {
        sqlx::query("UPDATE comments SET removed_by = NULL WHERE id = $1 OR parent_id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    let n: i64 = sqlx::query_scalar(
        "WITH x AS (UPDATE comments SET status = 'removed', removed_by = $2, removed_at = now() \
           WHERE (id = $1 OR parent_id = $1) AND status = 'active' RETURNING hidden) \
         SELECT count(*) FROM x WHERE hidden = ''",
    )
    .bind(id)
    .bind(by)
    .fetch_one(&mut *tx)
    .await?;
    count(&mut tx, post_id, -n).await?;
    tx.commit().await?;
    Ok(())
}

/// Puts back a comment you just deleted, with the replies that went with it.
async fn undo_remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let mut tx = s.db.begin().await?;
    // Rows removed together share the same removed_at, so replies deleted earlier stay deleted.
    let back: Vec<(Uuid, bool)> = sqlx::query_as(
        "UPDATE comments c SET status = 'active', removed_by = NULL, removed_at = NULL \
         FROM comments t \
         WHERE t.id = $1 AND t.status = 'removed' AND t.removed_by = $2 \
           AND t.removed_at > now() - make_interval(secs => $3) \
           AND (t.parent_id IS NULL OR EXISTS (SELECT 1 FROM comments p WHERE p.id = t.parent_id AND p.status = 'active')) \
           AND (c.id = t.id OR c.parent_id = t.id) \
           AND c.status = 'removed' AND c.removed_by = $2 AND c.removed_at = t.removed_at \
         RETURNING c.post_id, c.hidden = ''",
    )
    .bind(id)
    .bind(user.id)
    .bind(UNDO_SECONDS as f64)
    .fetch_all(&mut *tx)
    .await?;
    let Some((post_id, _)) = back.first() else {
        return Err(AppError::NotFound("It's too late to undo that".into()));
    };
    let seen = back.iter().filter(|(_, seen)| *seen).count();
    count(&mut tx, *post_id, seen as i64).await?;
    tx.commit().await?;
    decisions::put_back(&s, "comment", id, user.id).await?;
    Ok(Json(json!({ "restored": back.len() })))
}

/// Puts back a comment a moderator took down, with the replies that went with it.
/// When the comment it answers is gone by now, it joins that one: it comes back if that does.
pub async fn restore(s: &AppState, id: Uuid) -> AppResult<()> {
    let joined = sqlx::query(
        "UPDATE comments c SET removed_by = p.removed_by, removed_at = p.removed_at FROM comments p \
         WHERE c.id = $1 AND c.status = 'removed' AND p.id = c.parent_id AND p.status = 'removed'",
    )
    .bind(id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if joined > 0 {
        return Ok(());
    }
    sqlx::query(
        "WITH back AS (UPDATE comments c SET status = 'active', removed_by = NULL, removed_at = NULL \
           FROM comments t WHERE t.id = $1 AND t.status = 'removed' AND (c.id = t.id OR c.parent_id = t.id) \
             AND c.status = 'removed' AND c.removed_at IS NOT DISTINCT FROM t.removed_at RETURNING c.post_id, c.hidden) \
         UPDATE posts SET comment_count = comment_count + (SELECT count(*) FROM back WHERE hidden = '') \
         WHERE id IN (SELECT post_id FROM back)",
    )
    .bind(id)
    .execute(&s.db)
    .await?;
    Ok(())
}

async fn set_like(s: &AppState, user: &AuthUser, id: Uuid, on: bool) -> AppResult<Json<Value>> {
    let (post_id, author): (Uuid, Uuid) = sqlx::query_as(
        "SELECT post_id, author_id FROM comments WHERE id = $1 AND status = 'active' AND (hidden = '' OR author_id = $2) AND NOT is_blocked($2, author_id)",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(gone)?;
    content::one(s, Some(user.id), post_id).await?;
    let mut tx = s.db.begin().await?;
    let q = if on {
        "INSERT INTO comment_likes (user_id, comment_id) VALUES ($1,$2) ON CONFLICT DO NOTHING"
    } else {
        "DELETE FROM comment_likes WHERE user_id = $1 AND comment_id = $2"
    };
    let changed = sqlx::query(q)
        .bind(user.id)
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if changed == 1 {
        sqlx::query("UPDATE comments SET like_count = GREATEST(like_count + $2, 0) WHERE id = $1")
            .bind(id)
            .bind(if on { 1 } else { -1 })
            .execute(&mut *tx)
            .await?;
    }
    let count: i32 = sqlx::query_scalar("SELECT like_count FROM comments WHERE id = $1")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    if changed == 1 {
        let t = Target {
            post: Some(post_id),
            comment: Some(id),
        };
        if on {
            notify(s, author, user.id, "comment_like", t).await;
        } else {
            retract(s, author, user.id, "comment_like", t).await;
        }
    }
    Ok(Json(json!({ "liked": on, "like_count": count })))
}

async fn like(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("like:{}", u.id), 600, 3600).await?;
    set_like(&s, &u, id, true).await
}
async fn unlike(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    set_like(&s, &u, id, false).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_correction_is_a_small_edit() {
        let text = "I saw this last weak in Penang, and it was even better in person";
        assert!(small_edit(text, &text.replace("weak", "week")));
        assert!(small_edit(text, text));
        assert!(small_edit("aaa", "aa"));
        assert!(!small_edit(
            text,
            "Something else that was written by somebody else"
        ));
        assert!(!small_edit("Hi", &format!("Hi {text}")));
    }
}
