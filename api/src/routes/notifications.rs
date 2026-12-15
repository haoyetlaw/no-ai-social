//! Activity notifications: likes, comments, follows, mentions, tags and reposts.

use axum::{
    extract::{Query, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content,
    error::AppResult,
    hub,
    models::{UserSummary, SUMMARY_COLUMNS},
    state::AppState,
};

const PAGE: i64 = 30;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/notifications", get(list))
        .route("/notifications/unread", get(unread))
        .route("/notifications/read", post(mark_read))
}

/// What a notification points at.
#[derive(Clone, Copy, Default)]
pub struct Target {
    pub post: Option<Uuid>,
    pub comment: Option<Uuid>,
}

/// Records a notification for `user` and pushes a live nudge to them.
/// Never fails the request that caused it: problems are only logged.
pub async fn notify(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) {
    if user == actor {
        return;
    }
    let res = sqlx::query(
        "INSERT INTO notifications (id, user_id, actor_id, kind, post_id, comment_id) \
         SELECT $1,$2,$3,$4,$5,$6 \
         WHERE NOT EXISTS (SELECT 1 FROM users WHERE id = $2 AND (status <> 'active' OR $4 = ANY(notify_off))) AND NOT is_blocked($2, $3) \
         ON CONFLICT DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(user)
    .bind(actor)
    .bind(kind)
    .bind(t.post)
    .bind(t.comment)
    .execute(&s.db)
    .await;
    match res {
        Ok(r) if r.rows_affected() > 0 => {
            hub::publish(s, &[user], &json!({ "type": "notification", "kind": kind })).await;
            crate::push::activity(s, user, actor, kind, t);
        }
        Ok(_) => {}
        Err(e) => tracing::warn!("notification not saved: {e}"),
    }
}

/// Removes a notification when the action is undone (unlike, unfollow, cancelled request).
pub async fn retract(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) {
    let res = sqlx::query(
        "DELETE FROM notifications WHERE user_id = $1 AND actor_id = $2 AND kind = $3 \
         AND post_id IS NOT DISTINCT FROM $4 AND comment_id IS NOT DISTINCT FROM $5",
    )
    .bind(user)
    .bind(actor)
    .bind(kind)
    .bind(t.post)
    .bind(t.comment)
    .execute(&s.db)
    .await;
    if let Err(e) = res {
        tracing::warn!("notification not removed: {e}");
    }
}

/// Notifies everyone @mentioned in `text` who exists and is active, except people in `skip`
/// (already told about this action another way, such as the post's author getting "comment").
pub async fn notify_mentions(s: &AppState, actor: Uuid, text: &str, t: Target, skip: &[Uuid]) {
    let names = content::mentions(text);
    if names.is_empty() {
        return;
    }
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM users WHERE username = ANY($1::citext[]) AND status = 'active'",
    )
    .bind(&names)
    .fetch_all(&s.db)
    .await
    .unwrap_or_default();
    for id in ids.into_iter().filter(|id| !skip.contains(id)) {
        notify(s, id, actor, "mention", t).await;
    }
}

#[derive(Deserialize)]
struct CursorQ {
    cursor: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Row {
    /// Aliased: the actor's columns below bring their own `id`, which would win.
    #[sqlx(rename = "notification_id")]
    id: Uuid,
    kind: String,
    created_at: DateTime<Utc>,
    read_at: Option<DateTime<Utc>>,
    post_id: Option<Uuid>,
    post_kind: Option<String>,
    post_caption: Option<String>,
    post_thumb: Option<String>,
    comment_id: Option<Uuid>,
    comment_body: Option<String>,
    ticket_id: Option<Uuid>,
    ticket_number: Option<i64>,
    ticket_subject: Option<String>,
    ticket_status: Option<String>,
    i_follow_actor: Option<String>,
    #[sqlx(flatten)]
    actor: UserSummary,
}

#[derive(Serialize)]
struct NotificationView {
    id: Uuid,
    kind: String,
    actor: UserSummary,
    created_at: DateTime<Utc>,
    read: bool,
    post: Option<Value>,
    comment: Option<Value>,
    /// For support notifications: the ticket they're about.
    ticket: Option<Value>,
    /// "none", "pending" or "accepted": lets the list show a Follow back button.
    follow_status: String,
}

async fn list(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<CursorQ>,
) -> AppResult<Json<Value>> {
    let (at, id) = content::decode_cursor(q.cursor.as_deref())?;
    let rows: Vec<Row> = sqlx::query_as(&format!(
        "SELECT n.id AS notification_id, n.kind, n.created_at, n.read_at, \
                p.id AS post_id, p.kind AS post_kind, left(p.caption, 120) AS post_caption, \
                (SELECT coalesce(m.thumb_url, m.url) FROM post_media pm JOIN media m ON m.id = pm.media_id \
                  WHERE pm.post_id = p.id ORDER BY pm.position LIMIT 1) AS post_thumb, \
                c.id AS comment_id, left(c.body, 120) AS comment_body, \
                t.id AS ticket_id, t.number AS ticket_number, t.subject AS ticket_subject, t.status AS ticket_status, \
                (SELECT f.status FROM follows f WHERE f.follower_id = $1 AND f.followee_id = n.actor_id) AS i_follow_actor, \
                {SUMMARY_COLUMNS} \
         FROM notifications n \
         JOIN users u ON u.id = n.actor_id AND u.status = 'active' \
         LEFT JOIN posts p ON p.id = n.post_id AND p.status = 'active' \
         LEFT JOIN comments c ON c.id = n.comment_id AND c.status = 'active' \
         LEFT JOIN support_tickets t ON t.id = n.ticket_id \
         WHERE n.user_id = $1 AND (n.created_at, n.id) < ($2, $3) \
           AND (n.post_id IS NULL OR p.id IS NOT NULL) \
           AND (n.comment_id IS NULL OR c.id IS NOT NULL) \
         ORDER BY n.created_at DESC, n.id DESC LIMIT $4"
    ))
    .bind(user.id)
    .bind(at)
    .bind(id)
    .bind(PAGE)
    .fetch_all(&s.db)
    .await?;
    let next = (rows.len() as i64 == PAGE)
        .then(|| {
            rows.last()
                .map(|r| content::encode_cursor(r.created_at, r.id))
        })
        .flatten();
    let items: Vec<NotificationView> = rows
        .into_iter()
        .map(|r| NotificationView {
            id: r.id,
            kind: r.kind,
            created_at: r.created_at,
            read: r.read_at.is_some(),
            post: r.post_id.map(|id| {
                json!({ "id": id, "kind": r.post_kind, "caption": r.post_caption, "thumb_url": r.post_thumb })
            }),
            comment: r
                .comment_id
                .map(|id| json!({ "id": id, "body": r.comment_body })),
            ticket: r.ticket_id.map(|id| {
                json!({ "id": id, "number": r.ticket_number, "subject": r.ticket_subject, "status": r.ticket_status })
            }),
            follow_status: r.i_follow_actor.unwrap_or_else(|| "none".into()),
            actor: r.actor,
        })
        .collect();
    Ok(Json(json!({ "items": items, "next_cursor": next })))
}

async fn unread(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM notifications WHERE user_id = $1 AND read_at IS NULL",
    )
    .bind(user.id)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({ "count": n })))
}

async fn mark_read(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    sqlx::query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL")
        .bind(user.id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "count": 0 })))
}
