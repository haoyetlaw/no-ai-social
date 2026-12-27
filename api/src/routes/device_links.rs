//! Approving a new device from an old one by scanning a code.
//!
//! One device shows a QR code, the other scans it. The code holds secrets that never reach the
//! server, and the server carries two notes between the devices: a public key to seal for (when
//! the old device shows the code) and the sealed chat keys. Both are signed with the code's
//! secret, so the server can neither read the keys nor slip in its own.
use axum::{
    extract::{Path, State},
    routing::{get, post},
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
    routes::e2ee::valid_public_key,
    state::AppState,
};

/// How long a code works.
const LIFE_SECS: i32 = 300;
/// Room for the keys of 200 devices, in base64 characters.
const MAX_SEALED: usize = 60_000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/e2ee/links", post(create))
        .route("/e2ee/links/{id}", get(read).delete(remove))
        .route("/e2ee/links/{id}/offer", post(offer))
        .route("/e2ee/links/{id}/keys", post(keys))
}

#[derive(Serialize, sqlx::FromRow)]
struct Link {
    id: Uuid,
    side: String,
    device_id: Option<Uuid>,
    /// The new device's name and age, to recognise it by.
    label: Option<String>,
    device_since: Option<DateTime<Utc>>,
    public_key: Option<String>,
    key_mac: Option<String>,
    sealed: Option<String>,
    sealed_mac: Option<String>,
}

async fn find(s: &AppState, id: Uuid, user: Uuid) -> AppResult<Link> {
    sqlx::query_as::<_, Link>(
        "SELECT l.id, l.side, l.device_id, d.label, d.created_at AS device_since, l.public_key, \
           l.key_mac, l.sealed, l.sealed_mac \
         FROM device_links l LEFT JOIN e2ee_devices d ON d.id = l.device_id \
         WHERE l.id = $1 AND l.user_id = $2 AND l.created_at > now() - make_interval(secs => $3)",
    )
    .bind(id)
    .bind(user)
    .bind(LIFE_SECS as f64)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(gone)
}

fn gone() -> AppError {
    AppError::NotFound("That code has expired. Make a new one".into())
}

fn valid_mac(m: &str) -> bool {
    B64.decode(m).is_ok_and(|b| b.len() == 32)
}

/// Tells your devices that something changed; they fetch the link to see what.
async fn announce(s: &AppState, user: Uuid, id: Uuid, asking: Option<(Uuid, String)>) {
    let mut ev = json!({ "type": "device_link", "id": id });
    if let Some((device, label)) = asking {
        ev["asking"] = json!({ "device_id": device, "label": label });
    }
    hub::publish(s, &[user], &ev).await;
}

async fn own_device(s: &AppState, user: Uuid, device: Uuid) -> AppResult<String> {
    sqlx::query_scalar(
        "SELECT label FROM e2ee_devices WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
    )
    .bind(device)
    .bind(user)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::BadRequest("That isn't one of your devices".into()))
}

#[derive(Deserialize)]
struct NewLink {
    side: String,
    /// The device that wants the keys, when it's the one showing the code.
    #[serde(default)]
    device_id: Option<Uuid>,
}

async fn create(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewLink>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("device-link:{}", user.id), 60, 86400).await?;
    let asking = match (b.side.as_str(), b.device_id) {
        ("new", Some(d)) => Some((d, own_device(&s, user.id, d).await?)),
        ("old", None) => None,
        _ => return Err(AppError::BadRequest("Say which device this is".into())),
    };
    sweep(&s).await?;
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO device_links (id, user_id, side, device_id) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(user.id)
        .bind(&b.side)
        .bind(b.device_id)
        .execute(&s.db)
        .await?;
    if asking.is_some() {
        announce(&s, user.id, id, asking).await;
    }
    Ok(Json(json!({ "id": id, "expires_in": LIFE_SECS })))
}

async fn read(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Link>> {
    Ok(Json(find(&s, id, user.id).await?))
}

#[derive(Deserialize)]
struct Offer {
    device_id: Uuid,
    public_key: String,
    mac: String,
}

/// The new device scanned the old one's code, and says what to seal the keys for.
async fn offer(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Offer>,
) -> AppResult<Json<Value>> {
    if !valid_public_key(&b.public_key) || !valid_mac(&b.mac) {
        return Err(AppError::BadRequest("That key is malformed".into()));
    }
    find(&s, id, user.id).await?;
    own_device(&s, user.id, b.device_id).await?;
    let done = sqlx::query(
        "UPDATE device_links SET device_id = $3, public_key = $4, key_mac = $5 \
         WHERE id = $1 AND user_id = $2 AND side = 'old' AND public_key IS NULL",
    )
    .bind(id)
    .bind(user.id)
    .bind(b.device_id)
    .bind(&b.public_key)
    .bind(&b.mac)
    .execute(&s.db)
    .await?
    .rows_affected();
    if done == 0 {
        return Err(AppError::Conflict("That code was already used".into()));
    }
    announce(&s, user.id, id, None).await;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct Keys {
    sealed: String,
    mac: String,
}

/// The old device approved: here are the keys, sealed for the new one.
async fn keys(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Keys>,
) -> AppResult<Json<Value>> {
    if b.sealed.is_empty()
        || b.sealed.len() > MAX_SEALED
        || B64.decode(&b.sealed).is_err()
        || !valid_mac(&b.mac)
    {
        return Err(AppError::BadRequest("Those keys are malformed".into()));
    }
    find(&s, id, user.id).await?;
    let done = sqlx::query(
        "UPDATE device_links SET sealed = $3, sealed_mac = $4 \
         WHERE id = $1 AND user_id = $2 AND sealed IS NULL AND (side = 'new' OR public_key IS NOT NULL)",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.sealed)
    .bind(&b.mac)
    .execute(&s.db)
    .await?
    .rows_affected();
    if done == 0 {
        return Err(AppError::Conflict("That code was already used".into()));
    }
    announce(&s, user.id, id, None).await;
    Ok(Json(json!({ "ok": true })))
}

/// Done, or called off by either device.
async fn remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM device_links WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    announce(&s, user.id, id, None).await;
    Ok(Json(json!({ "ok": true })))
}

/// Deletes codes that ran out, with any keys nobody picked up.
pub async fn sweep(s: &AppState) -> AppResult<u64> {
    Ok(
        sqlx::query(
            "DELETE FROM device_links WHERE created_at < now() - make_interval(secs => $1)",
        )
        .bind(LIFE_SECS as f64)
        .execute(&s.db)
        .await?
        .rows_affected(),
    )
}
