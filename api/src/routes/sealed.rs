//! Files for end-to-end encrypted chats: photos, videos and voice messages.
//!
//! The browser encrypts the file with a random key before uploading it, and the key travels
//! inside the sealed message. The server stores bytes it cannot read, so it can't convert,
//! preview or check them. They live in `sealed_files`, apart from `media`, which keeps them
//! out of posts and stories.
use axum::{
    extract::{DefaultBodyLimit, Multipart, State},
    middleware::map_request,
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    ratelimit,
    routes::media::{in_turns, stream_to_worker},
    state::AppState,
};

/// 100 MB of video, plus the encryption's own few bytes per chunk.
pub const MAX_SEALED_BYTES: u64 = 101 * 1024 * 1024;

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/media/sealed",
        post(upload)
            .layer(DefaultBodyLimit::max(MAX_SEALED_BYTES as usize + 64 * 1024))
            .layer(map_request(in_turns)),
    )
}

/// Stores one encrypted file. Its id goes into a message as `file_id` within a day.
async fn upload(
    State(s): State<AppState>,
    user: AuthUser,
    mut form: Multipart,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("upload:{}", user.id), 200, 3600).await?;
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        if field.name() != Some("file") {
            continue;
        }
        let (body, size) = stream_to_worker(&s, field, "/media/sealed", MAX_SEALED_BYTES).await?;
        let (id, url) = save(&s, user.id, &body, size).await?;
        return Ok(Json(json!({ "id": id, "url": url })));
    }
    Err(AppError::BadRequest("Choose a file to upload".into()))
}

/// Notes down an encrypted file the worker has stored. Returns its id and address.
pub async fn save(s: &AppState, owner: Uuid, body: &Value, size: u64) -> AppResult<(Uuid, String)> {
    let url = body["url"]
        .as_str()
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("worker gave no url")))?;
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO sealed_files (id, owner_id, url, size_bytes) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(owner)
        .bind(url)
        .bind(size as i64)
        .execute(&s.db)
        .await?;
    Ok((id, url.to_string()))
}

/// Deletes files from storage, then their rows. If storage is down the rows stay without a
/// message, and the hourly sweep tries again.
async fn remove(s: &AppState, files: Vec<(Uuid, String)>) -> AppResult<()> {
    if files.is_empty() {
        return Ok(());
    }
    let (ids, urls): (Vec<Uuid>, Vec<String>) = files.into_iter().unzip();
    s.http
        .post(format!("{}/media/sealed/delete", s.config.worker_url))
        .json(&json!({ "urls": urls }))
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await?
        .error_for_status()?;
    sqlx::query("DELETE FROM sealed_files WHERE id = ANY($1)")
        .bind(&ids)
        .execute(&s.db)
        .await?;
    Ok(())
}

/// SQL for "a report needs this file": from when it's reported until 30 days after a moderator
/// decided, in case the decision is looked at again. Use it on an unaliased `sealed_files`.
const EVIDENCE: &str = "EXISTS (SELECT 1 FROM reports r WHERE r.sealed_url = sealed_files.url \
     AND (r.status = 'open' OR r.resolved_at > now() - interval '30 days'))";

/// Lets go of an unsent message's file and deletes it in the background. A file that is evidence
/// stays, and the hourly sweep deletes it later.
pub async fn forget(s: &AppState, message: Uuid) -> AppResult<()> {
    let files: Vec<(Uuid, String, bool)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE sealed_files SET message_id = NULL WHERE message_id = $1 RETURNING id, url, {EVIDENCE}"
    )))
    .bind(message)
    .fetch_all(&s.db)
    .await?;
    let files: Vec<(Uuid, String)> = files
        .into_iter()
        .filter(|(_, _, evidence)| !evidence)
        .map(|(id, url, _)| (id, url))
        .collect();
    if !files.is_empty() {
        let s = s.clone();
        tokio::spawn(async move {
            if let Err(e) = remove(&s, files).await {
                tracing::warn!("deleting an unsent file failed, the sweep retries: {e}");
            }
        });
    }
    Ok(())
}

/// Deletes encrypted files that no message has used for a day. Returns how many.
pub async fn sweep(s: &AppState) -> AppResult<u64> {
    let files: Vec<(Uuid, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT id, url FROM sealed_files WHERE message_id IS NULL \
         AND created_at < now() - interval '1 day' AND NOT {EVIDENCE} LIMIT 500"
    )))
    .fetch_all(&s.db)
    .await?;
    let n = files.len() as u64;
    remove(s, files).await?;
    Ok(n)
}
