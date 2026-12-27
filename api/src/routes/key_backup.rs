//! Encrypted backup of a person's chat keys.
//!
//! A recovery code made in the browser opens the backup, and never reaches the server. Each
//! device seals its private key for a public key made from that code. A new device that is
//! given the code can then open the messages that were sealed for the earlier ones, which the
//! server still stores. The server only keeps sealed keys it can't open.
use std::collections::HashSet;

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
    routes::e2ee::valid_public_key,
    state::AppState,
};

/// Keys in one backup. People have up to 10 devices at a time, plus the ones they replaced.
const MAX_ENTRIES: usize = 200;
/// Upper bound for one sealed key, in base64 characters.
const MAX_SEALED_KEY: usize = 1000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/e2ee/backup", get(current).post(create))
        .route("/e2ee/backup/{id}", delete(remove))
        .route("/e2ee/backup/{id}/keys", post(add))
}

#[derive(Serialize, Deserialize, sqlx::FromRow)]
struct Entry {
    device_id: Uuid,
    sealed: String,
    mac: String,
}

impl Entry {
    fn check(&self) -> AppResult<()> {
        let mac_ok = B64.decode(&self.mac).is_ok_and(|b| b.len() == 32);
        let sealed_ok = !self.sealed.is_empty()
            && self.sealed.len() <= MAX_SEALED_KEY
            && B64.decode(&self.sealed).is_ok();
        if mac_ok && sealed_ok {
            Ok(())
        } else {
            Err(AppError::BadRequest("That backup is malformed".into()))
        }
    }
}

/// Your backup, or `{backup: null}`.
async fn current(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let found: Option<(Uuid, String, DateTime<Utc>)> =
        sqlx::query_as("SELECT id, public_key, created_at FROM key_backups WHERE user_id = $1")
            .bind(user.id)
            .fetch_optional(&s.db)
            .await?;
    let Some((id, public_key, created_at)) = found else {
        return Ok(Json(json!({ "backup": null })));
    };
    let keys = sqlx::query_as::<_, Entry>(
        "SELECT device_id, sealed, mac FROM key_backup_entries WHERE backup_id = $1 ORDER BY created_at",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({ "backup": {
        "id": id, "public_key": public_key, "created_at": created_at, "keys": keys,
    } })))
}

#[derive(Deserialize)]
struct NewBackup {
    public_key: String,
    keys: Vec<Entry>,
    /// The backup this one takes the place of. Null when there is none yet.
    #[serde(default)]
    replaces: Option<Uuid>,
}

/// Starts a backup. When there already is one, `replaces` must name it, so two devices
/// setting it up at once can't quietly make each other's code useless.
async fn create(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewBackup>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("key-backup:{}", user.id), 20, 86400).await?;
    if !valid_public_key(&b.public_key) || b.keys.is_empty() || b.keys.len() > MAX_ENTRIES {
        return Err(AppError::BadRequest("That backup is malformed".into()));
    }
    let mut tx = s.db.begin().await?;
    // One at a time per person, also when there is no backup row to lock yet.
    sqlx::query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE")
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    let old: Option<Uuid> = sqlx::query_scalar("SELECT id FROM key_backups WHERE user_id = $1")
        .bind(user.id)
        .fetch_optional(&mut *tx)
        .await?;
    if old != b.replaces {
        return Err(AppError::Conflict(
            "Your backup was just changed on another device. Reload to see it".into(),
        ));
    }
    if let Some(old) = old {
        sqlx::query("DELETE FROM key_backups WHERE id = $1")
            .bind(old)
            .execute(&mut *tx)
            .await?;
    }
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO key_backups (id, user_id, public_key) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(user.id)
        .bind(&b.public_key)
        .execute(&mut *tx)
        .await?;
    store(&mut tx, user.id, id, &b.keys).await?;
    tx.commit().await?;
    announce(&s, user.id).await;
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
struct MoreKeys {
    keys: Vec<Entry>,
}

/// Adds the keys of a device that was given the code. 404 means the backup was replaced or
/// turned off since.
async fn add(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<MoreKeys>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("key-backup-add:{}", user.id), 100, 86400).await?;
    let mut tx = s.db.begin().await?;
    let mine: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM key_backups WHERE id = $1 AND user_id = $2 FOR UPDATE")
            .bind(id)
            .bind(user.id)
            .fetch_optional(&mut *tx)
            .await?;
    if mine.is_none() {
        return Err(AppError::NotFound("That backup is gone".into()));
    }
    let have: Vec<Uuid> =
        sqlx::query_scalar("SELECT device_id FROM key_backup_entries WHERE backup_id = $1")
            .bind(id)
            .fetch_all(&mut *tx)
            .await?;
    let total: HashSet<Uuid> = have
        .into_iter()
        .chain(b.keys.iter().map(|k| k.device_id))
        .collect();
    if total.len() > MAX_ENTRIES {
        return Err(AppError::BadRequest("That backup is full".into()));
    }
    store(&mut tx, user.id, id, &b.keys).await?;
    tx.commit().await?;
    Ok(Json(json!({ "ok": true })))
}

async fn store(
    tx: &mut sqlx::PgConnection,
    user: Uuid,
    backup: Uuid,
    keys: &[Entry],
) -> AppResult<()> {
    for k in keys {
        k.check()?;
    }
    let ids: HashSet<Uuid> = keys.iter().map(|k| k.device_id).collect();
    // Removed devices count too: their keys open the messages from their time.
    let own: i64 =
        sqlx::query_scalar("SELECT count(*) FROM e2ee_devices WHERE user_id = $1 AND id = ANY($2)")
            .bind(user)
            .bind(ids.iter().copied().collect::<Vec<_>>())
            .fetch_one(&mut *tx)
            .await?;
    if ids.len() != keys.len() || own != ids.len() as i64 {
        return Err(AppError::BadRequest(
            "A backup holds each of your own devices once".into(),
        ));
    }
    for k in keys {
        sqlx::query(
            "INSERT INTO key_backup_entries (backup_id, device_id, sealed, mac) VALUES ($1, $2, $3, $4) \
             ON CONFLICT (backup_id, device_id) DO UPDATE SET sealed = excluded.sealed, mac = excluded.mac",
        )
        .bind(backup)
        .bind(k.device_id)
        .bind(&k.sealed)
        .bind(&k.mac)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

async fn remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let done = sqlx::query("DELETE FROM key_backups WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?
        .rows_affected();
    if done == 0 {
        return Err(AppError::NotFound("That backup is gone".into()));
    }
    announce(&s, user.id).await;
    Ok(Json(json!({ "removed": true })))
}

/// Tells the person's other devices that the backup changed, so they stop saying "backed up".
async fn announce(s: &AppState, user: Uuid) {
    hub::publish(s, &[user], &json!({ "type": "key_backup" })).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entries_are_checked() {
        let entry = |sealed: usize, mac: usize| Entry {
            device_id: Uuid::nil(),
            sealed: B64.encode(vec![1u8; sealed]),
            mac: B64.encode(vec![2u8; mac]),
        };
        assert!(entry(200, 32).check().is_ok());
        assert!(entry(0, 32).check().is_err());
        assert!(entry(200, 31).check().is_err());
        assert!(entry(MAX_SEALED_KEY, 32).check().is_err());
        let mut odd = entry(200, 32);
        odd.sealed = "not base64!".into();
        assert!(odd.check().is_err());
    }
}
