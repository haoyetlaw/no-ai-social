//! Public keys for end-to-end encrypted direct messages.
//!
//! Each browser (or app install) makes its own key pair with libsodium and uploads only
//! the public half. Senders seal every message once per device of both people in the
//! chat (libsodium `crypto_box`: X25519 + XSalsa20-Poly1305), so the server stores and
//! relays text it cannot read. The server is trusted to hand out the right keys; people
//! check that it did by comparing the safety number shown in the chat details.
use std::collections::{HashMap, HashSet};

use axum::{
    extract::{Path, State},
    routing::{delete, get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    hub, ratelimit,
    state::AppState,
};

/// A device that hasn't checked in for this long stops getting new messages.
const STALE_DAYS: i32 = 90;
const MAX_DEVICES: i64 = 10;
/// Upper bound for one sealed message, in base64 characters.
pub const MAX_CIPHERTEXT: usize = 24_000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/e2ee/devices", get(my_devices).post(register))
        .route("/e2ee/devices/{id}", delete(revoke))
        .route("/e2ee/devices/{id}/seen", post(seen))
        .route("/conversations/{id}/keys", get(conversation_keys))
}

/// SQL for "this device still gets new messages".
pub const ACTIVE: &str = "revoked_at IS NULL AND last_seen_at > now() - make_interval(days => 90)";

#[derive(Serialize, sqlx::FromRow)]
struct DeviceView {
    id: Uuid,
    user_id: Uuid,
    public_key: String,
    label: String,
    created_at: DateTime<Utc>,
    last_seen_at: DateTime<Utc>,
    active: bool,
}

fn device_query(filter: &str) -> String {
    format!(
        "SELECT id, user_id, public_key, label, created_at, last_seen_at, ({ACTIVE}) AS active \
         FROM e2ee_devices WHERE {filter} ORDER BY created_at"
    )
}

/// Checks that a base64 string is a 32-byte X25519 public key.
pub fn valid_public_key(k: &str) -> bool {
    B64.decode(k).map(|b| b.len() == 32).unwrap_or(false)
}

/// A 24-byte crypto_box nonce in base64.
fn valid_nonce(n: &str) -> bool {
    B64.decode(n).map(|b| b.len() == 24).unwrap_or(false)
}

#[derive(Deserialize)]
struct NewDevice {
    public_key: String,
    #[serde(default)]
    label: String,
}

async fn register(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewDevice>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("e2ee-dev:{}", user.id), 20, 86400).await?;
    if !valid_public_key(&b.public_key) {
        return Err(AppError::BadRequest("That isn't a valid public key".into()));
    }
    let label: String = b.label.trim().chars().take(60).collect();
    let mut tx = s.db.begin().await?;
    // Past the limit, the device that has been quiet longest stops getting messages.
    let active: i64 = sqlx::query_scalar(&format!(
        "SELECT count(*) FROM e2ee_devices WHERE user_id = $1 AND {ACTIVE}"
    ))
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    if active >= MAX_DEVICES {
        sqlx::query(&format!(
            "UPDATE e2ee_devices SET revoked_at = now() WHERE id = (SELECT id FROM e2ee_devices \
             WHERE user_id = $1 AND {ACTIVE} ORDER BY last_seen_at LIMIT 1)"
        ))
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    }
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO e2ee_devices (id, user_id, public_key, label) VALUES ($1,$2,$3,$4)")
        .bind(id)
        .bind(user.id)
        .bind(&b.public_key)
        .bind(&label)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    announce(&s, user.id).await?;
    Ok(Json(json!({ "id": id })))
}

async fn my_devices(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let rows =
        sqlx::query_as::<_, DeviceView>(&device_query("user_id = $1 AND revoked_at IS NULL"))
            .bind(user.id)
            .fetch_all(&s.db)
            .await?;
    Ok(Json(json!({ "items": rows })))
}

/// Called when the app opens, so the device keeps getting messages. 404 means the key was
/// removed (from another device, or for being quiet too long) and the app makes a new one.
async fn seen(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let ok = sqlx::query(
        "UPDATE e2ee_devices SET last_seen_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL \
         AND last_seen_at > now() - make_interval(days => $3)",
    )
    .bind(id)
    .bind(user.id)
    .bind(STALE_DAYS)
    .execute(&s.db)
    .await?
    .rows_affected()
        == 1;
    if !ok {
        return Err(AppError::NotFound("This device's key was removed".into()));
    }
    Ok(Json(json!({ "ok": true })))
}

async fn revoke(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let done = sqlx::query(
        "UPDATE e2ee_devices SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
    )
    .bind(id)
    .bind(user.id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if done == 0 {
        return Err(AppError::NotFound(
            "That device isn't yours or is gone".into(),
        ));
    }
    announce(&s, user.id).await?;
    Ok(Json(json!({ "revoked": true })))
}

/// Tells everyone this person has a one-to-one chat with (and their own other devices)
/// that their keys changed, so open chats re-fetch keys instead of sealing for a stale set.
async fn announce(s: &AppState, user: Uuid) -> AppResult<()> {
    let mut people: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT other.user_id FROM conversation_members me \
         JOIN conversations c ON c.id = me.conversation_id AND NOT c.is_group \
         JOIN conversation_members other ON other.conversation_id = c.id AND other.user_id <> $1 \
         WHERE me.user_id = $1 LIMIT 2000",
    )
    .bind(user)
    .fetch_all(&s.db)
    .await?;
    people.push(user);
    hub::publish(s, &people, &json!({ "type": "keys", "user_id": user })).await;
    Ok(())
}

/// Everyone's keys in a chat. `devices` are the ones a new message must be sealed for;
/// `past_devices` are older keys that may still have sent earlier messages.
async fn conversation_keys(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let conv: Option<bool> = sqlx::query_scalar(
        "SELECT c.is_group FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id \
         WHERE c.id = $1 AND cm.user_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    let is_group = conv.ok_or_else(|| AppError::NotFound("That chat doesn't exist".into()))?;
    let rows = sqlx::query_as::<_, DeviceView>(&device_query(
        "user_id IN (SELECT user_id FROM conversation_members WHERE conversation_id = $1)",
    ))
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    let mut members: HashMap<Uuid, (Vec<&DeviceView>, Vec<&DeviceView>)> = HashMap::new();
    for d in &rows {
        let e = members.entry(d.user_id).or_default();
        if d.active {
            e.0.push(d);
        } else {
            e.1.push(d);
        }
    }
    let ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(id)
            .fetch_all(&s.db)
            .await?;
    let list: Vec<Value> = ids
        .iter()
        .map(|uid| {
            let (active, past) = members.remove(uid).unwrap_or_default();
            json!({ "user_id": uid, "devices": active, "past_devices": past })
        })
        .collect();
    // Only one-to-one chats are end-to-end encrypted for now.
    let encrypted = !is_group
        && ids.len() == 2
        && list.iter().all(|m| {
            m["devices"]
                .as_array()
                .map(|a| !a.is_empty())
                .unwrap_or(false)
        });
    Ok(Json(json!({
        "end_to_end": encrypted,
        "is_group": is_group,
        "members": list,
    })))
}

#[derive(Deserialize, Clone)]
pub struct Envelope {
    pub device_id: Uuid,
    pub nonce: String,
    pub ciphertext: String,
}

/// Checks a sealed message before it's stored: a one-to-one chat, sent from one of the
/// sender's own current devices, and sealed for exactly the current devices of both
/// people. A mismatch means someone added or removed a device; the app fetches the keys
/// again and re-seals.
pub async fn check_envelopes(
    s: &AppState,
    sender: Uuid,
    members: &[Uuid],
    is_group: bool,
    sender_device: Option<Uuid>,
    envelopes: &[Envelope],
) -> AppResult<Uuid> {
    if is_group || members.len() != 2 {
        return Err(AppError::BadRequest(
            "Only one-to-one chats are end-to-end encrypted".into(),
        ));
    }
    let device = sender_device
        .ok_or_else(|| AppError::BadRequest("Say which device sealed the message".into()))?;
    let current: Vec<(Uuid, Uuid)> = sqlx::query_as(&format!(
        "SELECT id, user_id FROM e2ee_devices WHERE user_id = ANY($1) AND {ACTIVE}"
    ))
    .bind(members)
    .fetch_all(&s.db)
    .await?;
    if !current.iter().any(|(d, u)| *d == device && *u == sender) {
        return Err(AppError::Conflict(
            "This device's encryption key was removed. Reload to set it up again".into(),
        ));
    }
    // Both people need a key; otherwise the message would be unreadable for one of them.
    if members.iter().any(|m| !current.iter().any(|(_, u)| u == m)) {
        return Err(AppError::Conflict("keys_changed".into()));
    }
    let want: HashSet<Uuid> = current.iter().map(|(d, _)| *d).collect();
    let got: HashSet<Uuid> = envelopes.iter().map(|e| e.device_id).collect();
    if got.len() != envelopes.len() || want != got {
        return Err(AppError::Conflict("keys_changed".into()));
    }
    for e in envelopes {
        if !valid_nonce(&e.nonce)
            || e.ciphertext.is_empty()
            || e.ciphertext.len() > MAX_CIPHERTEXT
            || B64.decode(&e.ciphertext).is_err()
        {
            return Err(AppError::BadRequest("That message is malformed".into()));
        }
    }
    Ok(device)
}

/// Sealed copies of these messages that the given user's devices can open, by message.
pub async fn envelopes_for(
    s: &AppState,
    user: Uuid,
    message_ids: &[Uuid],
) -> AppResult<HashMap<Uuid, Vec<Value>>> {
    if message_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT e.message_id, e.device_id, e.nonce, e.ciphertext FROM message_envelopes e \
         JOIN e2ee_devices d ON d.id = e.device_id WHERE e.message_id = ANY($1) AND d.user_id = $2",
    )
    .bind(message_ids)
    .bind(user)
    .fetch_all(&s.db)
    .await?;
    let mut map: HashMap<Uuid, Vec<Value>> = HashMap::new();
    for (mid, dev, nonce, ct) in rows {
        map.entry(mid)
            .or_default()
            .push(json!({ "device_id": dev, "nonce": nonce, "ciphertext": ct }));
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_nonces_have_exact_sizes() {
        assert!(valid_public_key(&B64.encode([7u8; 32])));
        assert!(!valid_public_key(&B64.encode([7u8; 31])));
        assert!(!valid_public_key("not base64!"));
        assert!(valid_nonce(&B64.encode([1u8; 24])));
        assert!(!valid_nonce(&B64.encode([1u8; 12])));
    }
}
