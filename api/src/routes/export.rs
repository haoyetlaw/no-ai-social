//! Downloading your data. The app puts the parts together into one file, because messages in
//! encrypted chats can only be opened on your own device (web/src/lib/exportData.js).
//!
//! Links to files in these answers work for a week: see `media_links`.
#![allow(clippy::type_complexity)] // row tuples read straight from SQL
use axum::{
    extract::{Path, Query, State},
    routing::get,
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::AppResult,
    ratelimit,
    routes::{auth, messages},
    state::AppState,
};

/// Messages per request.
const PAGE: i64 = 200;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me/export", get(export))
        .route("/me/export/chats/{id}", get(chat))
}

/// Everything you've shared, except messages, which come chat by chat from `chat`.
async fn export(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("export:{}", user.id), 5, 3600).await?;
    let me = auth::load_me(&s, user.id).await?;
    let posts: Vec<(Uuid, String, String, String, DateTime<Utc>, Value)> = sqlx::query_as(
        "SELECT p.id, p.kind, p.title, p.caption, p.created_at, \
           COALESCE(jsonb_agg(jsonb_build_object('kind', m.media_type, 'url', m.url, 'alt', pm.alt, 'subtitles', pm.subtitles) ORDER BY pm.position) FILTER (WHERE m.url IS NOT NULL), '[]') \
         FROM posts p LEFT JOIN post_media pm ON pm.post_id = p.id LEFT JOIN media m ON m.id = pm.media_id \
         WHERE p.author_id = $1 AND p.status IN ('active', 'draft') GROUP BY p.id ORDER BY p.created_at",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let comments: Vec<(Uuid, Uuid, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, post_id, body, created_at FROM comments WHERE author_id = $1 AND status = 'active' ORDER BY created_at",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let stories: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', st.id, 'caption', st.caption, 'description', st.alt, 'close_friends_only', st.close_friends, 'created_at', st.created_at, 'expires_at', st.expires_at, \
           'media', jsonb_build_object('kind', m.media_type, 'url', m.url), \
           'views', (SELECT count(*) FROM story_views v WHERE v.story_id = st.id), \
           'highlights', ARRAY(SELECT h.title FROM highlight_items i JOIN highlights h ON h.id = i.highlight_id WHERE i.story_id = st.id)) \
         FROM stories st JOIN media m ON m.id = st.media_id WHERE st.author_id = $1 AND st.status = 'active' ORDER BY st.created_at",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let series: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', x.id, 'title', x.title, 'description', x.description, 'created_at', x.created_at, \
           'posts', ARRAY(SELECT sp.post_id FROM series_posts sp JOIN posts p ON p.id = sp.post_id \
                          WHERE sp.series_id = x.id AND p.status IN ('active', 'draft') ORDER BY sp.position)) \
         FROM series x WHERE x.author_id = $1 AND x.status = 'active' ORDER BY x.created_at",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let chats: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', c.id, 'is_group', c.is_group, 'title', c.title, 'joined_at', me.joined_at, \
           'members', ARRAY(SELECT u.username::text FROM conversation_members x JOIN users u ON u.id = x.user_id WHERE x.conversation_id = c.id ORDER BY 1)) \
         FROM conversation_members me JOIN conversations c ON c.id = me.conversation_id WHERE me.user_id = $1 ORDER BY c.last_message_at DESC",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let following: Vec<String> = sqlx::query_scalar(
        "SELECT u.username::text FROM follows f JOIN users u ON u.id = f.followee_id WHERE f.follower_id = $1 AND f.status = 'accepted'",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let followers: Vec<String> = sqlx::query_scalar(
        "SELECT u.username::text FROM follows f JOIN users u ON u.id = f.follower_id WHERE f.followee_id = $1 AND f.status = 'accepted'",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let close_friends: Vec<String> = sqlx::query_scalar(
        "SELECT u.username::text FROM close_friends c JOIN users u ON u.id = c.friend_id WHERE c.owner_id = $1 ORDER BY 1",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({
        "exported_at": Utc::now(),
        "note": "Links to photos and videos in this file work for 7 days. Save the ones you want to keep.",
        "account": me,
        "posts": posts.into_iter().map(|(id, kind, title, caption, at, media)| json!({
            "id": id, "kind": kind, "title": title, "caption": caption, "created_at": at, "media": media
        })).collect::<Vec<_>>(),
        "comments": comments.into_iter().map(|(id, post, body, at)| json!({
            "id": id, "post_id": post, "body": body, "created_at": at
        })).collect::<Vec<_>>(),
        "stories": stories,
        "series": series,
        "chats": chats,
        "following": following,
        "followers": followers,
        "close_friends": close_friends,
    })))
}

#[derive(Deserialize)]
struct Before {
    before: Option<String>,
}

/// One chat's messages, newest first, in pages. Unsent messages aren't in it.
async fn chat(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Query(q): Query<Before>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("exportchat:{}", user.id), 3000, 3600).await?;
    Ok(Json(
        messages::page(&s, user.id, id, q.before.as_deref(), PAGE).await?,
    ))
}
