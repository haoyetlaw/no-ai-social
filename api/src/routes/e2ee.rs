//! Public keys for end-to-end encrypted chats.
//!
//! Each browser (or app install) makes its own key pair with libsodium and uploads only
//! the public half. A message is encrypted once with a random key, and that key is sealed
//! for every device of everyone in the chat (libsodium `crypto_box`: X25519 +
//! XSalsa20-Poly1305), so the server stores and relays messages it cannot read. The server is trusted to hand out the right keys; people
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

/// Upper bound for an encrypted message body, in base64 characters. Fits the longest text
/// plus a small video cover.
const MAX_SEALED: usize = 128_000;

/// SQL for "this device still gets new messages": seen in the last 90 days, or, for someone
/// who has been away longer, the last device they used. Without that second part a quiet
/// friend would silently turn a chat's encryption off. Use it on an unaliased `e2ee_devices`.
pub const ACTIVE: &str =
    "revoked_at IS NULL AND (last_seen_at > now() - make_interval(days => 90) \
    OR NOT EXISTS (SELECT 1 FROM e2ee_devices newer WHERE newer.user_id = e2ee_devices.user_id \
        AND newer.revoked_at IS NULL AND newer.last_seen_at > e2ee_devices.last_seen_at))";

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
    let active: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT count(*) FROM e2ee_devices WHERE user_id = $1 AND {ACTIVE}"
    )))
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    if active >= MAX_DEVICES {
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE e2ee_devices SET revoked_at = now() WHERE id = (SELECT id FROM e2ee_devices \
             WHERE user_id = $1 AND {ACTIVE} ORDER BY last_seen_at LIMIT 1)"
        )))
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
    let rows = sqlx::query_as::<_, DeviceView>(sqlx::AssertSqlSafe(device_query(
        "user_id = $1 AND revoked_at IS NULL",
    )))
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({ "items": rows })))
}

/// Called when the app opens, so the device keeps getting messages (or gets them again after
/// a long break). 404 means the key was removed and the app makes a new one.
async fn seen(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let was_active: Option<bool> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT ({ACTIVE}) FROM e2ee_devices WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL"
    )))
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    let Some(was_active) = was_active else {
        return Err(AppError::NotFound("This device's key was removed".into()));
    };
    sqlx::query("UPDATE e2ee_devices SET last_seen_at = now() WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    if !was_active {
        announce(&s, user.id).await?;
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

/// Tells everyone this person shares a chat with (and their own other devices)
/// that their keys changed, so open chats re-fetch keys instead of sealing for a stale set.
async fn announce(s: &AppState, user: Uuid) -> AppResult<()> {
    let mut people: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT other.user_id FROM conversation_members me \
         JOIN conversation_members other ON other.conversation_id = me.conversation_id AND other.user_id <> $1 \
         WHERE me.user_id = $1 LIMIT 2000",
    )
    .bind(user)
    .fetch_all(&s.db)
    .await?;
    people.push(user);
    hub::publish(s, &people, &json!({ "type": "keys", "user_id": user })).await;
    Ok(())
}

/// Another person's device as shown to the rest of a chat. Its name and when it was last
/// used stay private to its owner.
#[derive(sqlx::FromRow)]
struct ChatDevice {
    id: Uuid,
    user_id: Uuid,
    public_key: String,
    active: bool,
}

/// Everyone's keys in a chat. `devices` are the ones a new message must be sealed for;
/// `past_devices` are older keys that may still have sent earlier messages. People who left
/// a group are listed with `former: true` and only past devices, so what they wrote and how they
/// reacted while they were in it still opens.
async fn conversation_keys(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let conv: Option<(bool, bool)> = sqlx::query_as(
        "SELECT c.is_group, c.e2ee_since IS NOT NULL FROM conversations c \
         JOIN conversation_members cm ON cm.conversation_id = c.id \
         WHERE c.id = $1 AND cm.user_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    let (is_group, started) =
        conv.ok_or_else(|| AppError::NotFound("That chat doesn't exist".into()))?;
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM conversation_members WHERE conversation_id = $1 ORDER BY joined_at, user_id",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    let former: Vec<Uuid> = if is_group {
        sqlx::query_scalar(
            "SELECT sender_id FROM messages WHERE conversation_id = $1 AND encrypted \
             AND sender_id IS NOT NULL AND sender_id <> ALL($2) \
             UNION SELECT user_id FROM message_reactions WHERE sealed_in = $1 AND user_id <> ALL($2)",
        )
        .bind(id)
        .bind(&ids)
        .fetch_all(&s.db)
        .await?
    } else {
        vec![]
    };
    let everyone: Vec<Uuid> = ids.iter().chain(&former).copied().collect();
    let rows = sqlx::query_as::<_, ChatDevice>(sqlx::AssertSqlSafe(format!(
        "SELECT id, user_id, public_key, ({ACTIVE}) AS active FROM e2ee_devices \
         WHERE user_id = ANY($1) ORDER BY created_at"
    )))
    .bind(&everyone)
    .fetch_all(&s.db)
    .await?;
    let keys = |who: Uuid, pick: &dyn Fn(&ChatDevice) -> bool| -> Vec<Value> {
        rows.iter()
            .filter(|d| d.user_id == who && pick(d))
            .map(|d| json!({ "id": d.id, "public_key": d.public_key }))
            .collect()
    };
    let mut list: Vec<Value> = ids
        .iter()
        .map(|uid| {
            json!({
                "user_id": uid,
                "devices": keys(*uid, &|d| d.active),
                "past_devices": keys(*uid, &|d| !d.active),
            })
        })
        .collect();
    list.extend(former.iter().map(|uid| {
        json!({
            "user_id": uid, "former": true, "devices": [], "past_devices": keys(*uid, &|_| true),
        })
    }));
    let has_key = |uid: &Uuid| rows.iter().any(|d| d.user_id == *uid && d.active);
    Ok(Json(json!({
        "end_to_end": is_encrypted(is_group, started, ids.len(), ids.iter().all(has_key)),
        // Not any more, if `end_to_end` is false: the app then asks before it sends anything readable.
        "was_encrypted": started,
        "is_group": is_group,
        "members": list,
    })))
}

/// Whether new messages in a chat are end-to-end encrypted. It takes a key from everyone to
/// start. A group that has started stays encrypted: someone added without a key can't read
/// along until they open the app, instead of dropping the whole group to plain text.
fn is_encrypted(is_group: bool, started: bool, members: usize, all_have_keys: bool) -> bool {
    if is_group {
        started || all_have_keys
    } else {
        members == 2 && all_have_keys
    }
}

/// Refuses something readable for a chat that's end-to-end encrypted. The app may have looked just
/// before the last person got their key; it fetches the keys again and seals what it was sending.
pub async fn refuse_readable(
    s: &AppState,
    conv: Uuid,
    members: &[Uuid],
    is_group: bool,
) -> AppResult<()> {
    let (started, with_keys): (bool, i64) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT e2ee_since IS NOT NULL, (SELECT count(DISTINCT user_id) FROM e2ee_devices \
         WHERE user_id = ANY($2) AND {ACTIVE}) FROM conversations WHERE id = $1"
    )))
    .bind(conv)
    .bind(members)
    .fetch_one(&s.db)
    .await?;
    if is_encrypted(
        is_group,
        started,
        members.len(),
        with_keys == members.len() as i64,
    ) {
        return Err(AppError::Conflict("keys_changed".into()));
    }
    Ok(())
}

#[derive(Deserialize, Clone)]
pub struct Envelope {
    pub device_id: Uuid,
    pub nonce: String,
    pub ciphertext: String,
}

/// A message body encrypted with a random key (libsodium `crypto_secretbox`). The
/// envelopes carry that key.
#[derive(Deserialize, Clone)]
pub struct SealedBody {
    pub nonce: String,
    pub ciphertext: String,
}

impl SealedBody {
    pub fn check(&self) -> AppResult<()> {
        if !valid_nonce(&self.nonce)
            || self.ciphertext.is_empty()
            || self.ciphertext.len() > MAX_SEALED
            || B64.decode(&self.ciphertext).is_err()
        {
            return Err(AppError::BadRequest("That message is malformed".into()));
        }
        Ok(())
    }
}

/// Checks a sealed message before it's stored: sent from one of the sender's own current
/// devices, and sealed for exactly the current devices of everyone in the chat. A mismatch
/// means a person or a device was added or removed; the app fetches the keys again and
/// re-seals.
pub async fn check_envelopes(
    s: &AppState,
    sender: Uuid,
    conv: Uuid,
    members: &[Uuid],
    is_group: bool,
    sender_device: Option<Uuid>,
    envelopes: &[Envelope],
) -> AppResult<Uuid> {
    let device = sender_device
        .ok_or_else(|| AppError::BadRequest("Say which device sealed the message".into()))?;
    let current: Vec<(Uuid, Uuid)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT id, user_id FROM e2ee_devices WHERE user_id = ANY($1) AND {ACTIVE}"
    )))
    .bind(members)
    .fetch_all(&s.db)
    .await?;
    if !current.iter().any(|(d, u)| *d == device && *u == sender) {
        return Err(AppError::Conflict(
            "This device's encryption key was removed. Reload to set it up again".into(),
        ));
    }
    let started: bool =
        sqlx::query_scalar("SELECT e2ee_since IS NOT NULL FROM conversations WHERE id = $1")
            .bind(conv)
            .fetch_one(&s.db)
            .await?;
    let all_have_keys = members.iter().all(|m| current.iter().any(|(_, u)| u == m));
    if !is_encrypted(is_group, started, members.len(), all_have_keys) {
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

/// One message's sealed keys for each of these people, for live delivery.
pub async fn envelopes_by_member(
    s: &AppState,
    message: Uuid,
) -> AppResult<HashMap<Uuid, Vec<Value>>> {
    let rows: Vec<(Uuid, Uuid, String, String)> = sqlx::query_as(
        "SELECT d.user_id, e.device_id, e.nonce, e.ciphertext FROM message_envelopes e \
         JOIN e2ee_devices d ON d.id = e.device_id WHERE e.message_id = $1",
    )
    .bind(message)
    .fetch_all(&s.db)
    .await?;
    let mut map: HashMap<Uuid, Vec<Value>> = HashMap::new();
    for (user, dev, nonce, ct) in rows {
        map.entry(user)
            .or_default()
            .push(json!({ "device_id": dev, "nonce": nonce, "ciphertext": ct }));
    }
    Ok(map)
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

    #[test]
    fn encryption_starts_with_everyone_and_groups_keep_it() {
        // One-to-one: exactly two people, both with a key.
        assert!(is_encrypted(false, false, 2, true));
        assert!(!is_encrypted(false, true, 2, false));
        assert!(!is_encrypted(false, false, 1, true));
        // Groups: everyone to start, then it stays on.
        assert!(is_encrypted(true, false, 5, true));
        assert!(!is_encrypted(true, false, 5, false));
        assert!(is_encrypted(true, true, 5, false));
    }

    #[test]
    fn sealed_bodies_are_checked() {
        let body = |nonce: usize, len: usize| SealedBody {
            nonce: B64.encode(vec![1u8; nonce]),
            ciphertext: B64.encode(vec![2u8; len]),
        };
        assert!(body(24, 300).check().is_ok());
        assert!(body(12, 300).check().is_err());
        assert!(body(24, 0).check().is_err());
        assert!(body(24, MAX_SEALED).check().is_err());
    }
}
