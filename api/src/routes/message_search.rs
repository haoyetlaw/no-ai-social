//! What a browser needs to search messages by itself.
//!
//! The server can't read encrypted messages, so it can't search them. Instead it hands the
//! app everything that could match, newest first and in big pages without the extras a chat
//! screen needs, and the app opens and searches them on the device.
use axum::{
    extract::{Query, State},
    routing::get,
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content::{decode_cursor, encode_cursor},
    error::AppResult,
    ratelimit,
    routes::e2ee,
    state::AppState,
};

/// Messages per page.
const PAGE: i64 = 300;
/// A page also ends once it holds this much text. Encrypted videos carry their cover image.
const PAGE_BYTES: usize = 2 * 1024 * 1024;

pub fn router() -> Router<AppState> {
    Router::new().route("/messages/searchable", get(searchable))
}

#[derive(Deserialize)]
struct Page {
    /// Only this chat. Every chat you're in when left out.
    conversation: Option<Uuid>,
    before: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    conversation_id: Uuid,
    sender_id: Option<Uuid>,
    username: Option<String>,
    kind: String,
    body: String,
    created_at: DateTime<Utc>,
    edited_at: Option<DateTime<Utc>>,
    encrypted: bool,
    sealed_nonce: Option<String>,
    sealed_body: Option<String>,
    sender_key: Option<String>,
}

impl Row {
    fn bytes(&self) -> usize {
        self.body.len() + self.sealed_body.as_ref().map_or(0, String::len)
    }
}

/// How many of these sizes fit in a page. Always at least one, so paging moves on.
fn fits(sizes: impl Iterator<Item = usize>) -> usize {
    let mut total = 0;
    sizes
        .take_while(|n| {
            let first = total == 0;
            total += n.max(&1);
            first || total <= PAGE_BYTES
        })
        .count()
}

async fn searchable(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<Page>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("msg-search:{}", user.id), 1200, 3600).await?;
    let (at, id) = decode_cursor(q.before.as_deref())?;
    // The newest page of each chat first, so a long history in one chat is never read whole.
    let mut rows = sqlx::query_as::<_, Row>(
        "SELECT m.id, m.conversation_id, m.sender_id, u.username::text AS username, m.kind, m.body, \
           m.created_at, m.edited_at, m.encrypted, m.sealed_nonce, m.sealed_body, d.public_key AS sender_key \
         FROM ( \
           SELECT x.* FROM conversation_members cm CROSS JOIN LATERAL ( \
             SELECT id, conversation_id, sender_id, kind, body, created_at, edited_at, encrypted, sealed_nonce, sealed_body, sender_device \
             FROM messages WHERE conversation_id = cm.conversation_id AND (created_at, id) < ($3, $4) \
               AND created_at > coalesce(cm.cleared_at, '-infinity') \
               AND deleted_at IS NULL AND kind IN ('text', 'image', 'video') AND (encrypted OR body <> '') \
             ORDER BY created_at DESC, id DESC LIMIT $5) x \
           WHERE cm.user_id = $1 AND ($2::uuid IS NULL OR cm.conversation_id = $2) \
           ORDER BY x.created_at DESC, x.id DESC LIMIT $5) m \
         LEFT JOIN users u ON u.id = m.sender_id \
         LEFT JOIN e2ee_devices d ON d.id = m.sender_device \
         ORDER BY m.created_at DESC, m.id DESC",
    )
    .bind(user.id)
    .bind(q.conversation)
    .bind(at)
    .bind(id)
    .bind(PAGE)
    .fetch_all(&s.db)
    .await?;
    let found = rows.len();
    rows.truncate(fits(rows.iter().map(Row::bytes)));
    let next = (found as i64 == PAGE || rows.len() < found)
        .then(|| rows.last().map(|r| encode_cursor(r.created_at, r.id)))
        .flatten();
    let sealed: Vec<Uuid> = rows.iter().filter(|r| r.encrypted).map(|r| r.id).collect();
    let mut envelopes = e2ee::envelopes_for(&s, user.id, &sealed).await?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(|r| {
            let mut m = json!({
                "id": r.id,
                "conversation_id": r.conversation_id,
                "sender": r.sender_id.map(|id| json!({ "id": id, "username": r.username })),
                "kind": r.kind,
                "created_at": r.created_at,
                "edited_at": r.edited_at,
                "encrypted": r.encrypted,
                "body": if r.encrypted { "" } else { &r.body },
            });
            if r.encrypted {
                m["sender_key"] = json!(r.sender_key);
                m["envelopes"] = json!(envelopes.remove(&r.id).unwrap_or_default());
                if let (Some(nonce), Some(body)) = (r.sealed_nonce, r.sealed_body) {
                    m["sealed"] = json!({ "nonce": nonce, "ciphertext": body });
                }
            }
            m
        })
        .collect();
    Ok(Json(json!({ "items": items, "next_cursor": next })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_end_by_size_but_always_move_on() {
        assert_eq!(fits([10, 10, 10].into_iter()), 3);
        assert_eq!(fits([PAGE_BYTES * 2, 10].into_iter()), 1);
        assert_eq!(fits([10, PAGE_BYTES, 10].into_iter()), 1);
        assert_eq!(fits([0, 0].into_iter()), 2);
        assert_eq!(fits(std::iter::empty()), 0);
    }
}
