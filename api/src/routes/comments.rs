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
    content::{self, decode_cursor, encode_cursor},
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
};

const PAGE: i64 = 30;
const MAX_BODY: usize = 2200;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/posts/{id}/comments", get(list).post(create))
        .route("/comments/{id}/replies", get(replies))
        .route("/comments/{id}", axum::routing::delete(remove))
        .route("/comments/{id}/restore", post(undo_remove))
        .route("/comments/{id}/like", post(like).delete(unlike))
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
    like_count: i32,
    reply_count: i64,
    liked: bool,
    created_at: DateTime<Utc>,
    author: UserSummary,
    /// Typed in the app at a human pace with almost nothing pasted.
    typed_live: bool,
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
            like_count: r.like_count,
            reply_count: r.reply_count,
            liked: r.liked,
            created_at: r.created_at,
            typed_live: r.typed_live,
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

const SELECT: &str = "SELECT c.id, c.post_id, c.parent_id, c.body, c.attachment_type, c.attachment_url, c.duration_ms, c.like_count, \
       (SELECT count(*) FROM comments r WHERE r.parent_id = c.id AND r.status = 'active') AS reply_count, \
       EXISTS (SELECT 1 FROM comment_likes cl WHERE cl.comment_id = c.id AND cl.user_id = $1) AS liked, c.created_at, \
       u.id AS a_id, u.username::text AS a_username, u.display_name AS a_display_name, u.avatar_url AS a_avatar_url, u.is_private AS a_is_private, \
       (u.vouched_at IS NOT NULL) AS a_vouched, user_badges(u) AS a_badges, c.typed_live \
     FROM comments c JOIN users u ON u.id = c.author_id";

#[derive(Deserialize)]
struct CursorQ {
    cursor: Option<String>,
}

async fn fetch(
    s: &AppState,
    viewer: Option<Uuid>,
    filter: &str,
    id: Uuid,
    cursor: Option<&str>,
) -> AppResult<Json<Value>> {
    let (at, after) = decode_cursor(cursor)?;
    // Oldest first reads like a conversation, so the cursor walks forward in time.
    let (at, after) = if cursor.is_none() {
        (DateTime::<Utc>::UNIX_EPOCH, Uuid::nil())
    } else {
        (at, after)
    };
    let sql = format!(
        "{SELECT} WHERE {filter} AND c.status = 'active' AND u.status = 'active' AND NOT is_blocked($1, u.id) AND (c.created_at, c.id) > ($3, $4) \
         ORDER BY c.created_at, c.id LIMIT $5"
    );
    let rows: Vec<CommentView> = sqlx::query_as::<_, CommentRow>(sqlx::AssertSqlSafe(sql))
        .bind(viewer)
        .bind(id)
        .bind(at)
        .bind(after)
        .bind(PAGE)
        .fetch_all(&s.db)
        .await?
        .into_iter()
        .map(Into::into)
        .collect();
    let next = (rows.len() as i64 == PAGE)
        .then(|| rows.last().map(|c| encode_cursor(c.created_at, c.id)))
        .flatten();
    Ok(Json(json!({ "items": rows, "next_cursor": next })))
}

async fn list(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(post_id): Path<Uuid>,
    Query(q): Query<CursorQ>,
) -> AppResult<Json<Value>> {
    let viewer = v.map(|v| v.id);
    content::one(&s, viewer, post_id).await?;
    fetch(
        &s,
        viewer,
        "c.post_id = $2 AND c.parent_id IS NULL",
        post_id,
        q.cursor.as_deref(),
    )
    .await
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
        .ok_or_else(|| AppError::NotFound("That comment is gone".into()))?;
    content::one(&s, viewer, post_id).await?;
    fetch(&s, viewer, "c.parent_id = $2", id, q.cursor.as_deref()).await
}

#[derive(Deserialize)]
struct NewComment {
    #[serde(default)]
    body: String,
    parent_id: Option<Uuid>,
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
    if post.author.id != user.id {
        let allowed: bool = sqlx::query_scalar(
            "SELECT comment_policy = 'everyone' OR EXISTS (SELECT 1 FROM follows WHERE follower_id = $2 AND followee_id = $1 AND status = 'accepted') \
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
    let mut parent_author: Option<Uuid> = None;
    if let Some(pid) = b.parent_id {
        // Replies attach to the top comment, one level deep.
        let parent: Option<(Uuid, Uuid)> = sqlx::query_as("SELECT post_id, author_id FROM comments WHERE id = $1 AND parent_id IS NULL AND status = 'active' AND NOT is_blocked($2, author_id)")
            .bind(pid)
            .bind(user.id)
            .fetch_optional(&s.db)
            .await?;
        parent_author = parent.map(|p| p.1);
        if parent.map(|p| p.0) != Some(post_id) {
            return Err(AppError::BadRequest(
                "You can only reply to a comment on this post".into(),
            ));
        }
    }
    let typed_live = !body.is_empty()
        && b.writing
            .as_ref()
            .filter(|w| w.to_string().len() <= 100_000)
            .and_then(|w| crate::writing::verify(w, &body).ok())
            .is_some_and(|w| w.typed_live);
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "INSERT INTO comments (id, post_id, author_id, parent_id, body, attachment_type, attachment_url, media_id, duration_ms, typed_live) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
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
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE posts SET comment_count = comment_count + 1 WHERE id = $1")
        .bind(post_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let target = Target {
        post: Some(post_id),
        comment: Some(id),
    };
    notify(&s, post.author.id, user.id, "comment", target).await;
    if let Some(pa) = parent_author.filter(|pa| *pa != post.author.id) {
        notify(&s, pa, user.id, "reply", target).await;
    }
    let told: Vec<Uuid> = std::iter::once(post.author.id)
        .chain(parent_author)
        .collect();
    notify_mentions(&s, user.id, &body, target, &told).await;
    let c: CommentView =
        sqlx::query_as::<_, CommentRow>(sqlx::AssertSqlSafe(format!("{SELECT} WHERE c.id = $2")))
            .bind(Some(user.id))
            .bind(id)
            .fetch_one(&s.db)
            .await?
            .into();
    Ok(Json(json!(c)))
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
    let (author, post_author, post_id) =
        row.ok_or_else(|| AppError::NotFound("That comment is gone".into()))?;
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
    let n = sqlx::query("UPDATE comments SET status = 'removed', removed_by = $2, removed_at = now() WHERE (id = $1 OR parent_id = $1) AND status = 'active'")
        .bind(id)
        .bind(by)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    sqlx::query("UPDATE posts SET comment_count = GREATEST(comment_count - $2, 0) WHERE id = $1")
        .bind(post_id)
        .bind(n as i32)
        .execute(&mut *tx)
        .await?;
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
    let posts: Vec<Uuid> = sqlx::query_scalar(
        "UPDATE comments c SET status = 'active', removed_by = NULL, removed_at = NULL \
         FROM comments t \
         WHERE t.id = $1 AND t.status = 'removed' AND t.removed_by = $2 \
           AND t.removed_at > now() - make_interval(secs => $3) \
           AND (t.parent_id IS NULL OR EXISTS (SELECT 1 FROM comments p WHERE p.id = t.parent_id AND p.status = 'active')) \
           AND (c.id = t.id OR c.parent_id = t.id) \
           AND c.status = 'removed' AND c.removed_by = $2 AND c.removed_at = t.removed_at \
         RETURNING c.post_id",
    )
    .bind(id)
    .bind(user.id)
    .bind(UNDO_SECONDS as f64)
    .fetch_all(&mut *tx)
    .await?;
    let Some(post_id) = posts.first() else {
        return Err(AppError::NotFound("It's too late to undo that".into()));
    };
    sqlx::query("UPDATE posts SET comment_count = comment_count + $2 WHERE id = $1")
        .bind(post_id)
        .bind(posts.len() as i32)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    decisions::put_back(&s, "comment", id).await?;
    Ok(Json(json!({ "restored": posts.len() })))
}

/// Puts back a comment a moderator took down, with the replies that went with it.
pub async fn restore(s: &AppState, id: Uuid) -> AppResult<()> {
    sqlx::query(
        "WITH back AS (UPDATE comments c SET status = 'active', removed_by = NULL, removed_at = NULL \
           FROM comments t WHERE t.id = $1 AND t.status = 'removed' AND (c.id = t.id OR c.parent_id = t.id) \
             AND c.status = 'removed' AND c.removed_at IS NOT DISTINCT FROM t.removed_at RETURNING c.post_id) \
         UPDATE posts SET comment_count = comment_count + (SELECT count(*) FROM back) \
         WHERE id IN (SELECT post_id FROM back)",
    )
    .bind(id)
    .execute(&s.db)
    .await?;
    Ok(())
}

async fn set_like(s: &AppState, user: &AuthUser, id: Uuid, on: bool) -> AppResult<Json<Value>> {
    let (post_id, author): (Uuid, Uuid) = sqlx::query_as(
        "SELECT post_id, author_id FROM comments WHERE id = $1 AND status = 'active' AND NOT is_blocked($2, author_id)",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That comment is gone".into()))?;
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
