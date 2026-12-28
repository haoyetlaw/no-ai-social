use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AuthUser, MaybeUser},
    content::Variant,
    error::{AppError, AppResult},
    media_links,
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::{
        media::{refuse_generated, refuse_label},
        posts::owned_media,
    },
    state::AppState,
};

pub const MAX_HIGHLIGHT_ITEMS: i64 = 150;
const MAX_STORY_VIDEO_MS: i32 = 60_000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/stories", post(create))
        .route("/stories/feed", get(tray))
        .route("/stories/{id}", axum::routing::delete(remove))
        .route("/stories/{id}/view", post(view))
        .route("/stories/{id}/viewers", get(viewers))
        .route("/users/{username}/stories", get(user_stories))
        .route("/me/stories/archive", get(archive))
        .route("/users/{username}/highlights", get(user_highlights))
        .route("/highlights", post(create_highlight))
        .route(
            "/highlights/{id}",
            get(get_highlight)
                .patch(edit_highlight)
                .delete(delete_highlight),
        )
}

#[derive(Serialize, sqlx::FromRow)]
pub struct StoryView {
    id: Uuid,
    author_id: Uuid,
    media_type: String,
    url: String,
    thumb_url: Option<String>,
    duration_ms: Option<i32>,
    /// See `MediaView::ai_label` in content.rs.
    ai_label: String,
    /// See `MediaView::variants` in content.rs.
    variants: sqlx::types::Json<Vec<Variant>>,
    caption: String,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    seen: bool,
}

const STORY_SELECT: &str = "SELECT s.id, s.author_id, m.media_type, m.url, m.thumb_url, m.duration_ms, m.ai_label, m.variants, s.caption, s.created_at, s.expires_at, \
     EXISTS (SELECT 1 FROM story_views v WHERE v.story_id = s.id AND v.viewer_id = $1) AS seen \
   FROM stories s JOIN media m ON m.id = s.media_id";

#[derive(Deserialize)]
struct NewStory {
    media_id: Uuid,
    #[serde(default)]
    caption: String,
}

async fn create(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewStory>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("story:{}", user.id), 100, 86400).await?;
    let m = owned_media(&s, user.id, &[b.media_id]).await?.remove(0);
    refuse_generated(std::slice::from_ref(&m))?;
    if m.media_type == "audio" {
        return Err(AppError::BadRequest("Stories are photos or videos".into()));
    }
    if m.media_type == "video" && m.duration_ms.unwrap_or(0) > MAX_STORY_VIDEO_MS {
        return Err(AppError::BadRequest(
            "Story videos can be at most 60 seconds".into(),
        ));
    }
    let caption: String = b.caption.trim().chars().take(200).collect();
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO stories (id, author_id, media_id, caption) VALUES ($1,$2,$3,$4)")
        .bind(id)
        .bind(user.id)
        .bind(m.id)
        .bind(&caption)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "id": id })))
}

#[derive(Serialize)]
struct TrayEntry {
    user: UserSummary,
    stories: Vec<StoryView>,
    has_unseen: bool,
}

/// The stories bar on the home page: you first, then people you follow with unseen stories first.
/// Logged-out visitors follow no one, so their bar is empty.
async fn tray(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
) -> AppResult<Json<Vec<TrayEntry>>> {
    let Some(user) = user else {
        return Ok(Json(vec![]));
    };
    let authors = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM users u WHERE u.status = 'active' AND u.id IN \
           (SELECT $1 UNION ALL SELECT followee_id FROM follows WHERE follower_id = $1 AND status = 'accepted' \
              AND followee_id NOT IN (SELECT muted_id FROM mutes WHERE muter_id = $1)) \
         AND EXISTS (SELECT 1 FROM stories s WHERE s.author_id = u.id AND s.status = 'active' AND s.expires_at > now())"
    )))
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let ids: Vec<Uuid> = authors.iter().map(|a| a.id).collect();
    let stories = sqlx::query_as::<_, StoryView>(sqlx::AssertSqlSafe(format!(
        "{STORY_SELECT} WHERE s.author_id = ANY($2) AND s.status = 'active' AND s.expires_at > now() ORDER BY s.created_at"
    )))
    .bind(user.id)
    .bind(&ids)
    .fetch_all(&s.db)
    .await?;
    let mut tray: Vec<TrayEntry> = authors
        .into_iter()
        .map(|a| TrayEntry {
            user: a,
            stories: vec![],
            has_unseen: false,
        })
        .collect();
    for st in stories {
        if let Some(e) = tray.iter_mut().find(|e| e.user.id == st.author_id) {
            e.has_unseen |= !st.seen;
            e.stories.push(st);
        }
    }
    let me = user.id;
    tray.sort_by_key(|e| {
        let newest = e
            .stories
            .last()
            .map(|s| s.created_at.timestamp())
            .unwrap_or(0);
        (e.user.id != me, !e.has_unseen, -newest)
    });
    Ok(Json(tray))
}

async fn find_visible_user(s: &AppState, viewer: Option<Uuid>, username: &str) -> AppResult<Uuid> {
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, can_see($2, id) FROM users WHERE username = $1 AND status = 'active'",
    )
    .bind(username.trim())
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    match row {
        None => Err(AppError::NotFound("That account doesn't exist".into())),
        Some((_, false)) => Err(AppError::Forbidden("This account is private".into())),
        Some((id, true)) => Ok(id),
    }
}

async fn user_stories(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(username): Path<String>,
) -> AppResult<Json<Vec<StoryView>>> {
    let viewer = v.map(|v| v.id);
    let uid = find_visible_user(&s, viewer, &username).await?;
    let list = sqlx::query_as::<_, StoryView>(sqlx::AssertSqlSafe(format!(
        "{STORY_SELECT} WHERE s.author_id = $2 AND s.status = 'active' AND s.expires_at > now() ORDER BY s.created_at"
    )))
    .bind(viewer)
    .bind(uid)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

/// All your stories, including expired ones, to pick from for highlights.
async fn archive(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Vec<StoryView>>> {
    let list = sqlx::query_as::<_, StoryView>(sqlx::AssertSqlSafe(format!(
        "{STORY_SELECT} WHERE s.author_id = $1 AND s.status = 'active' ORDER BY s.created_at DESC LIMIT 1000"
    )))
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

async fn story_author(s: &AppState, id: Uuid) -> AppResult<Uuid> {
    sqlx::query_scalar("SELECT author_id FROM stories WHERE id = $1 AND status = 'active'")
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That story is gone".into()))
}

async fn view(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let author = story_author(&s, id).await?;
    let visible: bool = sqlx::query_scalar("SELECT can_see($1, $2)")
        .bind(user.id)
        .bind(author)
        .fetch_one(&s.db)
        .await?;
    if !visible {
        return Err(AppError::NotFound("That story is gone".into()));
    }
    if author != user.id {
        sqlx::query(
            "INSERT INTO story_views (story_id, viewer_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn viewers(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Vec<UserSummary>>> {
    if story_author(&s, id).await? != user.id {
        return Err(AppError::Forbidden(
            "Only the author can see who viewed a story".into(),
        ));
    }
    let list = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM story_views v JOIN users u ON u.id = v.viewer_id WHERE v.story_id = $1 ORDER BY v.viewed_at DESC LIMIT 500"
    )))
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

async fn remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let author = story_author(&s, id).await?;
    if author != user.id && user.role != "admin" {
        return Err(AppError::Forbidden("You can't delete this story".into()));
    }
    sqlx::query("UPDATE stories SET status = 'removed' WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "deleted": true })))
}

// ---------- highlights ----------

#[derive(Serialize, sqlx::FromRow)]
struct HighlightSummary {
    id: Uuid,
    title: String,
    cover_url: Option<String>,
    item_count: i64,
}

async fn user_highlights(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(username): Path<String>,
) -> AppResult<Json<Vec<HighlightSummary>>> {
    let uid = find_visible_user(&s, v.map(|v| v.id), &username).await?;
    let list = sqlx::query_as::<_, HighlightSummary>(
        "SELECT h.id, h.title, \
           COALESCE(h.cover_url, (SELECT COALESCE(m.thumb_url, m.url) FROM highlight_items hi JOIN stories st ON st.id = hi.story_id \
              JOIN media m ON m.id = st.media_id WHERE hi.highlight_id = h.id AND st.status = 'active' ORDER BY hi.added_at LIMIT 1)) AS cover_url, \
           (SELECT count(*) FROM highlight_items hi JOIN stories st ON st.id = hi.story_id WHERE hi.highlight_id = h.id AND st.status = 'active') AS item_count \
         FROM highlights h WHERE h.owner_id = $1 ORDER BY h.created_at",
    )
    .bind(uid)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

async fn highlight_owner(s: &AppState, id: Uuid) -> AppResult<Uuid> {
    sqlx::query_scalar("SELECT owner_id FROM highlights WHERE id = $1")
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That highlight is gone".into()))
}

async fn get_highlight(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let viewer = v.map(|v| v.id);
    let owner = highlight_owner(&s, id).await?;
    let visible: bool = sqlx::query_scalar("SELECT can_see($1, $2)")
        .bind(viewer)
        .bind(owner)
        .fetch_one(&s.db)
        .await?;
    if !visible {
        return Err(AppError::Forbidden("This account is private".into()));
    }
    let title: String = sqlx::query_scalar("SELECT title FROM highlights WHERE id = $1")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    let stories = sqlx::query_as::<_, StoryView>(sqlx::AssertSqlSafe(format!(
        "{STORY_SELECT} JOIN highlight_items hi ON hi.story_id = s.id WHERE hi.highlight_id = $2 AND s.status = 'active' ORDER BY hi.added_at"
    )))
    .bind(viewer)
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(
        json!({ "id": id, "title": title, "owner_id": owner, "stories": stories }),
    ))
}

fn clean_title(t: &str) -> AppResult<String> {
    let t = t.trim().to_string();
    if t.is_empty() || t.chars().count() > 30 {
        return Err(AppError::BadRequest(
            "Highlight names are 1 to 30 characters".into(),
        ));
    }
    Ok(t)
}

/// Adds stories to a highlight, keeping it at 150 at most.
async fn add_items(
    tx: &mut sqlx::PgConnection,
    owner: Uuid,
    highlight: Uuid,
    story_ids: &[Uuid],
) -> AppResult<()> {
    let mut story_ids = story_ids.to_vec();
    story_ids.sort();
    story_ids.dedup();
    let story_ids = &story_ids[..];
    let owned: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM stories WHERE id = ANY($1) AND author_id = $2 AND status = 'active'",
    )
    .bind(story_ids)
    .bind(owner)
    .fetch_one(&mut *tx)
    .await?;
    if owned != story_ids.len() as i64 {
        return Err(AppError::BadRequest(
            "You can only add your own stories".into(),
        ));
    }
    sqlx::query("INSERT INTO highlight_items (highlight_id, story_id, added_at) \
         SELECT $1, story, now() + n * interval '1 microsecond' FROM unnest($2::uuid[]) WITH ORDINALITY AS x(story, n) \
         ON CONFLICT DO NOTHING")
        .bind(highlight)
        .bind(story_ids)
        .execute(&mut *tx)
        .await?;
    let total: i64 =
        sqlx::query_scalar("SELECT count(*) FROM highlight_items WHERE highlight_id = $1")
            .bind(highlight)
            .fetch_one(&mut *tx)
            .await?;
    if total > MAX_HIGHLIGHT_ITEMS {
        return Err(AppError::BadRequest(format!(
            "A highlight holds at most {MAX_HIGHLIGHT_ITEMS} stories"
        )));
    }
    Ok(())
}

#[derive(Deserialize)]
struct NewHighlight {
    title: String,
    story_ids: Vec<Uuid>,
}

async fn create_highlight(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewHighlight>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("highlight:{}", user.id), 60, 3600).await?;
    let title = clean_title(&b.title)?;
    if b.story_ids.is_empty() {
        return Err(AppError::BadRequest("Pick at least one story".into()));
    }
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    sqlx::query("INSERT INTO highlights (id, owner_id, title) VALUES ($1,$2,$3)")
        .bind(id)
        .bind(user.id)
        .bind(&title)
        .execute(&mut *tx)
        .await?;
    add_items(&mut tx, user.id, id, &b.story_ids).await?;
    tx.commit().await?;
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
struct EditHighlight {
    title: Option<String>,
    #[serde(default)]
    add: Vec<Uuid>,
    #[serde(default)]
    remove: Vec<Uuid>,
    cover_url: Option<String>,
}

async fn edit_highlight(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<EditHighlight>,
) -> AppResult<Json<Value>> {
    if highlight_owner(&s, id).await? != user.id {
        return Err(AppError::Forbidden("That highlight isn't yours".into()));
    }
    let mut tx = s.db.begin().await?;
    if let Some(t) = &b.title {
        sqlx::query("UPDATE highlights SET title = $2 WHERE id = $1")
            .bind(id)
            .bind(clean_title(t)?)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(c) = b.cover_url.as_deref().map(media_links::stored) {
        // The cover must be one of the user's own uploads.
        let label: Option<String> = sqlx::query_scalar("SELECT ai_label FROM media WHERE owner_id = $1 AND (url = $2 OR thumb_url = $2) LIMIT 1")
            .bind(user.id)
            .bind(c)
            .fetch_optional(&mut *tx)
            .await?;
        let label = label
            .ok_or_else(|| AppError::BadRequest("Pick a cover from your own photos".into()))?;
        refuse_label(&label)?;
        sqlx::query("UPDATE highlights SET cover_url = $2 WHERE id = $1")
            .bind(id)
            .bind(c)
            .execute(&mut *tx)
            .await?;
    }
    if !b.remove.is_empty() {
        sqlx::query("DELETE FROM highlight_items WHERE highlight_id = $1 AND story_id = ANY($2)")
            .bind(id)
            .bind(&b.remove)
            .execute(&mut *tx)
            .await?;
    }
    if !b.add.is_empty() {
        add_items(&mut tx, user.id, id, &b.add).await?;
    }
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}

async fn delete_highlight(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    if highlight_owner(&s, id).await? != user.id {
        return Err(AppError::Forbidden("That highlight isn't yours".into()));
    }
    sqlx::query("DELETE FROM highlights WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "deleted": true })))
}
