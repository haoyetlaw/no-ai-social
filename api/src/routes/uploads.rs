//! Big files sent in pieces, so an upload goes on where it stopped after the connection drops or
//! the app closes.
//!
//! `POST /uploads` starts one, `POST /uploads/{id}/{n}` sends piece `n`, `GET /uploads/{id}` says
//! which piece comes next, and `POST /uploads/{id}/finish` turns the pieces into the same thing a
//! plain upload gives. The pieces wait in storage (worker/app/pieces.py), not here.
use std::time::Duration;

use axum::{
    body::BodyDataStream,
    extract::{Path, Query, Request, State},
    routing::{get, post},
    Json, Router,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    ratelimit,
    routes::{
        media::{self, UploadQuery, MAX_FILE_BYTES},
        sealed::{self, MAX_SEALED_BYTES},
    },
    state::AppState,
};

/// Small enough to send again without much loss, big enough that a long video isn't hundreds of
/// requests.
const PIECE_BYTES: u64 = 8 * 1024 * 1024;
/// What one person can have half sent: the newest uploads up to this many files and bytes. Starting
/// another drops older ones, unless they are still arriving.
const MAX_OPEN: i64 = 20;
const MAX_OPEN_BYTES: i64 = 5 * 1024 * 1024 * 1024;
/// Joining takes seconds. If it seems to take longer, the server doing it has stopped.
const JOIN_MINUTES: i32 = 10;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/uploads", post(start))
        .route("/uploads/{id}", get(status).delete(cancel))
        .route("/uploads/{id}/finish", post(finish))
        .route("/uploads/{id}/{n}", post(piece))
}

fn pieces_in(size: i64) -> i32 {
    (size as u64).div_ceil(PIECE_BYTES) as i32
}

/// How long piece `n` of a file must be. None when the file has no such piece.
fn piece_size(size: i64, n: i32) -> Option<u64> {
    let from = u64::try_from(n).ok()?.checked_mul(PIECE_BYTES)?;
    let left = (size as u64).checked_sub(from)?;
    (left > 0).then_some(left.min(PIECE_BYTES))
}

#[derive(sqlx::FromRow)]
struct Upload {
    id: Uuid,
    name: String,
    mime: String,
    size_bytes: i64,
    sealed: bool,
    pieces: i32,
    result_id: Option<Uuid>,
}

#[derive(Serialize)]
struct UploadState {
    id: Uuid,
    /// The bytes in every piece but the last.
    piece_size: u64,
    /// The piece to send next. All of them are here when it equals `pieces`.
    next: i32,
    pieces: i32,
}

impl From<Upload> for UploadState {
    fn from(u: Upload) -> Self {
        UploadState {
            id: u.id,
            piece_size: PIECE_BYTES,
            next: u.pieces,
            pieces: pieces_in(u.size_bytes),
        }
    }
}

const COLUMNS: &str = "id, name, mime, size_bytes, sealed, pieces, result_id";

async fn load(s: &AppState, owner: Uuid, id: Uuid) -> AppResult<Upload> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM uploads WHERE id = $1 AND owner_id = $2"
    )))
    .bind(id)
    .bind(owner)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That upload is gone. Start it again".into()))
}

#[derive(Deserialize)]
struct StartBody {
    #[serde(default)]
    name: String,
    #[serde(default, rename = "type")]
    mime: String,
    size: u64,
    /// Encrypted in the browser, for an encrypted chat.
    #[serde(default)]
    sealed: bool,
}

async fn start(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<StartBody>,
) -> AppResult<Json<UploadState>> {
    ratelimit::check(&s, &format!("upload:{}", user.id), 200, 3600).await?;
    let max = if b.sealed {
        MAX_SEALED_BYTES
    } else {
        MAX_FILE_BYTES
    };
    if b.size == 0 {
        return Err(AppError::BadRequest("That file is empty".into()));
    }
    if b.size > max {
        return Err(AppError::BadRequest(format!(
            "That file is too big. The limit is {mb} MB",
            mb = max / 1024 / 1024
        )));
    }
    make_room(&s, user.id, b.size as i64).await?;
    let u: Upload = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "INSERT INTO uploads (id, owner_id, name, mime, size_bytes, sealed) \
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING {COLUMNS}"
    )))
    .bind(Uuid::now_v7())
    .bind(user.id)
    // The end of a long name, because that's where its ending (.mp4) is.
    .bind(last_chars(&b.name, 200))
    .bind(last_chars(&b.mime, 200))
    .bind(b.size as i64)
    .bind(b.sealed)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(u.into()))
}

/// Drops this person's older half-sent files when a new one of `size` bytes would be too much.
async fn make_room(s: &AppState, owner: Uuid, size: i64) -> AppResult<()> {
    let extra: Vec<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, arriving FROM (SELECT id, touched_at > now() - interval '10 minutes' AS arriving, \
           row_number() OVER newest AS files, sum(size_bytes) OVER newest AS bytes \
           FROM uploads WHERE owner_id = $1 AND result_id IS NULL \
           WINDOW newest AS (ORDER BY touched_at DESC, id DESC)) u \
         WHERE files >= $2 OR bytes + $3 > $4",
    )
    .bind(owner)
    .bind(MAX_OPEN)
    .bind(size)
    .bind(MAX_OPEN_BYTES)
    .fetch_all(&s.db)
    .await?;
    if extra.iter().any(|(_, arriving)| *arriving) {
        return Err(AppError::TooManyRequests(
            "A lot is uploading already. This file can start when another is done".into(),
        ));
    }
    for (id, _) in extra {
        remove(s, id).await?;
    }
    Ok(())
}

/// The last `n` characters, without the NUL that the database can't store.
fn last_chars(text: &str, n: usize) -> String {
    let clean: Vec<char> = text.chars().filter(|c| *c != '\0').collect();
    clean[clean.len().saturating_sub(n)..].iter().collect()
}

async fn status(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<UploadState>> {
    Ok(Json(load(&s, user.id, id).await?.into()))
}

/// The upload and how long piece `n` must be, or None when that piece is here already.
async fn expected(s: &AppState, owner: Uuid, id: Uuid, n: i32) -> AppResult<(Upload, Option<u64>)> {
    let u = load(s, owner, id).await?;
    let size = piece_size(u.size_bytes, n)
        .ok_or_else(|| AppError::BadRequest("That file has no such piece".into()))?;
    if n > u.pieces {
        return Err(AppError::Conflict(
            "A piece before that one is missing".into(),
        ));
    }
    let here = n < u.pieces || u.result_id.is_some();
    Ok((u, (!here).then_some(size)))
}

/// Reads a piece nobody needs, up to the most a piece can be.
async fn skip(mut body: BodyDataStream) {
    let mut read = 0;
    while let Some(Ok(chunk)) = body.next().await {
        read += chunk.len() as u64;
        if read > PIECE_BYTES {
            break;
        }
    }
}

/// Takes one piece; the body is its bytes. Sending a piece again is fine: the answer to the first
/// time may have been lost.
async fn piece(
    State(s): State<AppState>,
    user: AuthUser,
    Path((id, n)): Path<(Uuid, i32)>,
    req: Request,
) -> AppResult<Json<UploadState>> {
    let body = req.into_body().into_data_stream();
    let (mut u, size) = match expected(&s, user.id, id, n).await {
        Ok((u, Some(size))) => (u, size),
        // An answer before the piece is read would look like a dropped connection to a browser.
        early => {
            skip(body).await;
            return Ok(Json(early?.0.into()));
        }
    };
    // Passed on as it arrives. The worker checks that all of it came.
    let res = s
        .http
        .post(format!("{}/pieces/{id}/{n}", s.config.worker_url))
        .query(&[("size", size)])
        .body(reqwest::Body::wrap_stream(body.boxed()))
        .timeout(Duration::from_secs(1800))
        .send()
        .await?;
    worker_answer(res).await?;
    u.pieces = sqlx::query_scalar(
        "UPDATE uploads SET pieces = GREATEST(pieces, $2), touched_at = now() WHERE id = $1 RETURNING pieces",
    )
    .bind(id)
    .bind(n + 1)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That upload is gone. Start it again".into()))?;
    Ok(Json(u.into()))
}

/// The worker's answer. Its own trouble stays "try again"; a refused file says why.
async fn worker_answer(res: reqwest::Response) -> AppResult<Value> {
    if res.status().is_client_error() {
        return Err(media::worker_error(
            res.json().await.ok(),
            "We couldn't process that file",
        ));
    }
    Ok(res.error_for_status()?.json().await?)
}

/// Puts the pieces together. Answers like `POST /media`, or like `POST /media/sealed` for an
/// encrypted file. Asking again gives the same upload, not a second one.
async fn finish(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Query(q): Query<UploadQuery>,
) -> AppResult<Json<Value>> {
    let u = load(&s, user.id, id).await?;
    let result = match u.result_id {
        Some(done) => done,
        None => join(&s, user.id, &u).await?,
    };
    if u.sealed {
        let url: Option<String> =
            sqlx::query_scalar("SELECT url FROM sealed_files WHERE id = $1 AND owner_id = $2")
                .bind(result)
                .bind(user.id)
                .fetch_optional(&s.db)
                .await?;
        let url =
            url.ok_or_else(|| AppError::NotFound("That upload is gone. Start it again".into()))?;
        return Ok(Json(json!({ "id": result, "url": url })));
    }
    let view = media::settle(&s, user.id, result, &q).await?;
    Ok(Json(
        serde_json::to_value(view).map_err(anyhow::Error::from)?,
    ))
}

async fn join(s: &AppState, owner: Uuid, u: &Upload) -> AppResult<Uuid> {
    let count = pieces_in(u.size_bytes);
    if u.pieces < count {
        return Err(AppError::Conflict("The file isn't all here yet".into()));
    }
    let mine = sqlx::query(
        "UPDATE uploads SET joining_at = now() WHERE id = $1 AND result_id IS NULL \
         AND (joining_at IS NULL OR joining_at < now() - make_interval(mins => $2))",
    )
    .bind(u.id)
    .bind(JOIN_MINUTES)
    .execute(&s.db)
    .await?
    .rows_affected()
        == 1;
    if !mine {
        // An earlier request, whose answer got lost, is still at it (or just finished).
        return load(s, owner, u.id).await?.result_id.ok_or_else(|| {
            AppError::Unavailable("Still putting the file together. Try again in a moment".into())
        });
    }
    // On its own, so it's finished and noted down even if the person's connection drops now.
    let (state, upload) = (s.clone(), u.id);
    let ask = json!({
        "count": count,
        "size": u.size_bytes,
        "content_type": u.mime,
        "filename": u.name,
        "sealed": u.sealed,
    });
    let (size, sealed) = (u.size_bytes as u64, u.sealed);
    let work = async move {
        let s = state;
        let res = s
            .http
            .post(format!("{}/pieces/{upload}", s.config.worker_url))
            .json(&ask)
            .timeout(Duration::from_secs(JOIN_MINUTES as u64 * 60))
            .send()
            .await;
        let saved = async {
            let body = worker_answer(res?).await?;
            let result = if sealed {
                sealed::save(&s, owner, &body, size).await?.0
            } else {
                media::save(&s, owner, body, size, false, "").await?
            };
            sqlx::query("UPDATE uploads SET result_id = $2 WHERE id = $1")
                .bind(upload)
                .bind(result)
                .execute(&s.db)
                .await?;
            Ok::<_, AppError>(result)
        }
        .await;
        if saved.is_err() {
            sqlx::query("UPDATE uploads SET joining_at = NULL WHERE id = $1")
                .bind(upload)
                .execute(&s.db)
                .await?;
        }
        saved
    };
    tokio::spawn(work)
        .await
        .map_err(|e| AppError::Internal(e.into()))?
}

async fn cancel(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let u = load(&s, user.id, id).await?;
    remove(&s, u.id).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Deletes an upload's pieces and then its row, so that if storage is down the sweep tries again.
/// What a finished upload became stays.
async fn remove(s: &AppState, id: Uuid) -> AppResult<()> {
    let left: Option<i64> =
        sqlx::query_scalar("SELECT size_bytes FROM uploads WHERE id = $1 AND result_id IS NULL")
            .bind(id)
            .fetch_optional(&s.db)
            .await?;
    if let Some(size) = left {
        s.http
            .delete(format!("{}/pieces/{id}", s.config.worker_url))
            .query(&[("count", pieces_in(size))])
            .timeout(Duration::from_secs(60))
            .send()
            .await?
            .error_for_status()?;
    }
    sqlx::query("DELETE FROM uploads WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(())
}

/// Forgets uploads a day after their last piece: enough to carry on tomorrow morning, and the pieces
/// don't fill the disk. Returns how many.
pub async fn sweep(s: &AppState) -> AppResult<u64> {
    let old: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM uploads WHERE touched_at < now() - interval '1 day' LIMIT 500",
    )
    .fetch_all(&s.db)
    .await?;
    for id in &old {
        remove(s, *id).await?;
    }
    Ok(old.len() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    const P: i64 = PIECE_BYTES as i64;

    #[test]
    fn files_are_cut_into_pieces() {
        assert_eq!(pieces_in(1), 1);
        assert_eq!(pieces_in(P), 1);
        assert_eq!(pieces_in(P + 1), 2);
        assert_eq!(piece_size(P + 1, 0), Some(PIECE_BYTES));
        assert_eq!(piece_size(P + 1, 1), Some(1));
        assert_eq!(piece_size(P, 1), None);
        assert_eq!(piece_size(P, -1), None);
        assert_eq!(piece_size(P, i32::MAX), None);
        // The largest file stays within what the worker joins.
        assert!(pieces_in(MAX_FILE_BYTES as i64) <= 1000);
    }

    #[test]
    fn long_names_keep_their_ending() {
        let name = format!("{}.mp4", "é".repeat(300));
        assert!(last_chars(&name, 200).ends_with("é.mp4"));
        assert_eq!(last_chars(&name, 200).chars().count(), 200);
        assert_eq!(last_chars("a\0b.mp4", 200), "ab.mp4");
    }
}
