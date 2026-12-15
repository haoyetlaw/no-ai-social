//! Uploads: photos, videos and audio clips.
//!
//! The file streams through to the Python worker without being held in memory here.
//! Photos and audio come back converted. Videos convert in the background: the upload
//! answers with `status: "processing"`, and the app asks `GET /media/{id}` until the
//! video is `ready` (or `failed`). Only ready media can go into a post, story, comment or message.
use std::time::Duration;

use axum::{
    body::Bytes,
    extract::{multipart::Field, DefaultBodyLimit, Multipart, Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content::{MediaView, Variant},
    error::{AppError, AppResult},
    ratelimit,
    state::AppState,
};

/// Long-form videos: up to an hour and 1 GB, plus room for the form around the file.
pub const MAX_MEDIA_BYTES: usize = 1100 * 1024 * 1024;
const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
/// How long an upload waits for a video to convert before answering "processing".
/// Short clips (voice notes, most phone videos) are done well within it.
const WAIT_FOR_VIDEO: Duration = Duration::from_secs(20);

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/media",
            post(upload_media).layer(DefaultBodyLimit::max(MAX_MEDIA_BYTES)),
        )
        .route("/media/{id}", get(media_status))
}

/// An upload and where it is in processing.
#[derive(Serialize)]
pub struct UploadView {
    #[serde(flatten)]
    pub media: MediaView,
    /// "processing", "ready" or "failed".
    pub status: String,
    /// While processing: how far the conversion is, 0 to 1.
    pub progress: f32,
    /// When failed: why, in words for the person.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub error: String,
}

#[derive(Deserialize)]
struct Processed {
    media_type: String,
    url: String,
    thumb_url: Option<String>,
    width: Option<i32>,
    height: Option<i32>,
    duration_ms: Option<i32>,
    #[serde(default)]
    variants: Vec<Variant>,
}

/// The worker's answer to a job question.
#[derive(Deserialize)]
struct Job {
    state: String,
    #[serde(default)]
    progress: f32,
    result: Option<Processed>,
    #[serde(default)]
    error: String,
}

fn worker_error(body: Option<Value>, fallback: &str) -> AppError {
    let detail = body.and_then(|v| v["detail"].as_str().map(String::from));
    AppError::BadRequest(detail.unwrap_or_else(|| fallback.into()))
}

/// Uses up a camera ticket: it must exist and belong to this person.
async fn redeem_capture(s: &AppState, user: Uuid, ticket: &str) -> AppResult<()> {
    let mut r = s.redis.clone();
    let owner: Option<String> = redis::cmd("GETDEL")
        .arg(format!("capture:{ticket}"))
        .query_async(&mut r)
        .await?;
    if owner.as_deref() != Some(user.to_string().as_str()) {
        return Err(AppError::BadRequest(
            "That camera shot expired. Take the photo again.".into(),
        ));
    }
    Ok(())
}

/// Streams one form field to the worker. Returns the worker's answer and the file's size.
async fn stream_to_worker(s: &AppState, mut field: Field<'_>) -> AppResult<(Value, u64)> {
    let name = field.file_name().unwrap_or("upload").to_string();
    let mime = field
        .content_type()
        .unwrap_or("application/octet-stream")
        .to_string();
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(8);
    let body = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    let part = reqwest::multipart::Part::stream(reqwest::Body::wrap_stream(body))
        .file_name(name)
        .mime_str(&mime)?;
    let send = s
        .http
        .post(format!("{}/media/process", s.config.worker_url))
        .multipart(reqwest::multipart::Form::new().part("file", part))
        .send();
    // Read the browser's bytes and pass them on as they arrive.
    let pump = async move {
        let mut size: u64 = 0;
        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    size += chunk.len() as u64;
                    if size > MAX_FILE_BYTES {
                        let _ = tx.send(Err(std::io::Error::other("too large"))).await;
                        return Err(AppError::BadRequest("Files can be at most 1 GB".into()));
                    }
                    if tx.send(Ok(chunk)).await.is_err() {
                        // The worker already answered (it refused the file).
                        return Ok(size);
                    }
                }
                Ok(None) => return Ok(size),
                Err(_) => {
                    let _ = tx.send(Err(std::io::Error::other("cut off"))).await;
                    return Err(AppError::BadRequest(
                        "The upload was cut off. Try again".into(),
                    ));
                }
            }
        }
    };
    let (res, size) = tokio::join!(send, pump);
    let size = size?;
    let res = res?;
    let ok = res.status().is_success();
    let body = res.json::<Value>().await.ok();
    if !ok {
        return Err(worker_error(body, "We couldn't process that file"));
    }
    let body = body.ok_or_else(|| AppError::Internal(anyhow::anyhow!("worker sent no JSON")))?;
    Ok((body, size))
}

async fn ask_job(s: &AppState, job: &str) -> AppResult<Job> {
    let res = s
        .http
        .get(format!("{}/jobs/{job}", s.config.worker_url))
        .timeout(Duration::from_secs(10))
        .send()
        .await?;
    if res.status() == reqwest::StatusCode::NOT_FOUND {
        // The worker restarted and forgot the job.
        return Ok(Job {
            state: "failed".into(),
            progress: 0.0,
            result: None,
            error: "Processing stopped. Upload the file again".into(),
        });
    }
    Ok(res.error_for_status()?.json().await?)
}

const COLUMNS: &str =
    "id, media_type, url, thumb_url, width, height, duration_ms, captured_live, variants";

#[derive(sqlx::FromRow)]
struct Row {
    #[sqlx(flatten)]
    media: MediaView,
    status: String,
    job_id: Option<String>,
    error: String,
}

/// Saves a finished conversion on its media row.
async fn finish(s: &AppState, id: Uuid, p: &Processed) -> AppResult<()> {
    sqlx::query(
        "UPDATE media SET status = 'ready', job_id = NULL, media_type = $2, url = $3, thumb_url = $4, \
         width = $5, height = $6, duration_ms = $7, variants = $8 WHERE id = $1",
    )
    .bind(id)
    .bind(&p.media_type)
    .bind(&p.url)
    .bind(&p.thumb_url)
    .bind(p.width)
    .bind(p.height)
    .bind(p.duration_ms)
    .bind(sqlx::types::Json(&p.variants))
    .execute(&s.db)
    .await?;
    Ok(())
}

async fn fail(s: &AppState, id: Uuid, error: &str) -> AppResult<()> {
    sqlx::query("UPDATE media SET status = 'failed', job_id = NULL, error = $2 WHERE id = $1")
        .bind(id)
        .bind(error)
        .execute(&s.db)
        .await?;
    Ok(())
}

/// Brings a processing row up to date with its job. Returns the progress so far.
async fn refresh(s: &AppState, row: &mut Row) -> AppResult<f32> {
    let Some(job) = row.job_id.clone() else {
        return Ok(0.0);
    };
    let j = ask_job(s, &job).await?;
    match (j.state.as_str(), j.result) {
        ("done", Some(p)) => {
            finish(s, row.media.id, &p).await?;
            row.status = "ready".into();
            row.media.media_type = p.media_type;
            row.media.url = p.url;
            row.media.thumb_url = p.thumb_url;
            row.media.width = p.width;
            row.media.height = p.height;
            row.media.duration_ms = p.duration_ms;
            row.media.variants = sqlx::types::Json(p.variants);
            Ok(1.0)
        }
        ("failed", _) | ("done", None) => {
            let error = if j.error.is_empty() {
                "We couldn't process that file".to_string()
            } else {
                j.error
            };
            fail(s, row.media.id, &error).await?;
            row.status = "failed".into();
            row.error = error;
            Ok(0.0)
        }
        _ => Ok(j.progress),
    }
}

async fn load(s: &AppState, owner: Uuid, id: Uuid) -> AppResult<Row> {
    sqlx::query_as::<_, Row>(&format!(
        "SELECT {COLUMNS}, status, job_id, error FROM media WHERE id = $1 AND owner_id = $2"
    ))
    .bind(id)
    .bind(owner)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("Upload not found".into()))
}

fn view(row: Row, progress: f32) -> UploadView {
    UploadView {
        progress: if row.status == "ready" { 1.0 } else { progress },
        media: row.media,
        status: row.status,
        error: row.error,
    }
}

#[derive(Deserialize)]
struct UploadQuery {
    /// Seconds to wait for a video to convert before answering "processing" (0 to 20, default 20).
    wait: Option<u64>,
}

/// Uploads one photo, video or audio clip. Send `capture` (a camera ticket) before `file`.
async fn upload_media(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<UploadQuery>,
    mut form: Multipart,
) -> AppResult<Json<UploadView>> {
    ratelimit::check(&s, &format!("upload:{}", user.id), 200, 3600).await?;
    let mut captured_live = false;
    let mut answer: Option<(Value, u64)> = None;
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        match field.name() {
            Some("file") if answer.is_none() => answer = Some(stream_to_worker(&s, field).await?),
            Some("capture") => {
                let ticket = field.text().await.unwrap_or_default();
                if !ticket.is_empty() {
                    // A camera shot must come with a fresh, unused ticket issued to this person.
                    redeem_capture(&s, user.id, &ticket).await?;
                    captured_live = true;
                }
            }
            _ => {}
        }
    }
    let (body, size) =
        answer.ok_or_else(|| AppError::BadRequest("Choose a file to upload".into()))?;
    let id = Uuid::now_v7();

    let Some(job) = body["job"].as_str().map(String::from) else {
        // Converted already.
        let p: Processed = serde_json::from_value(body)
            .map_err(|e| AppError::Internal(anyhow::anyhow!("worker answer: {e}")))?;
        if captured_live && p.media_type != "image" {
            return Err(AppError::BadRequest("The camera only takes photos".into()));
        }
        sqlx::query(
            "INSERT INTO media (id, owner_id, media_type, url, thumb_url, width, height, duration_ms, captured_live, size_bytes) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        )
        .bind(id)
        .bind(user.id)
        .bind(&p.media_type)
        .bind(&p.url)
        .bind(&p.thumb_url)
        .bind(p.width)
        .bind(p.height)
        .bind(p.duration_ms)
        .bind(captured_live)
        .bind(size as i64)
        .execute(&s.db)
        .await?;
        return Ok(Json(view(load(&s, user.id, id).await?, 1.0)));
    };

    if captured_live {
        return Err(AppError::BadRequest("The camera only takes photos".into()));
    }
    sqlx::query(
        "INSERT INTO media (id, owner_id, media_type, url, status, job_id, size_bytes) \
         VALUES ($1, $2, 'video', '', 'processing', $3, $4)",
    )
    .bind(id)
    .bind(user.id)
    .bind(&job)
    .bind(size as i64)
    .execute(&s.db)
    .await?;
    // Most clips convert in seconds; wait a little so they come back ready.
    let wait = q.wait.map_or(WAIT_FOR_VIDEO, |w| {
        Duration::from_secs(w).min(WAIT_FOR_VIDEO)
    });
    let started = tokio::time::Instant::now();
    let mut row = load(&s, user.id, id).await?;
    let mut progress = 0.0;
    while row.status == "processing" && started.elapsed() < wait {
        tokio::time::sleep(Duration::from_millis(400)).await;
        progress = refresh(&s, &mut row).await?;
    }
    if row.status == "failed" {
        return Err(AppError::BadRequest(row.error));
    }
    Ok(Json(view(row, progress)))
}

/// Where an upload is: the app asks this while a video converts.
async fn media_status(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<UploadView>> {
    let mut row = load(&s, user.id, id).await?;
    let progress = if row.status == "processing" {
        refresh(&s, &mut row).await?
    } else {
        0.0
    };
    Ok(Json(view(row, progress)))
}

/// Loads uploads by id, checking the user owns each one and that it is ready. Keeps the given order.
pub async fn owned_media(s: &AppState, owner: Uuid, ids: &[Uuid]) -> AppResult<Vec<MediaView>> {
    let mut rows = sqlx::query_as::<_, Row>(&format!(
        "SELECT {COLUMNS}, status, job_id, error FROM media WHERE owner_id = $1 AND id = ANY($2)"
    ))
    .bind(owner)
    .bind(ids)
    .fetch_all(&s.db)
    .await?;
    // A video may have finished since anyone last asked.
    for row in rows.iter_mut().filter(|r| r.status == "processing") {
        refresh(s, row).await?;
    }
    ids.iter()
        .map(|id| {
            let row = rows.iter().find(|m| &m.media.id == id).ok_or_else(|| {
                AppError::BadRequest("One of the files is missing. Upload it again".into())
            })?;
            match row.status.as_str() {
                "ready" => Ok(row.media.clone()),
                "processing" => Err(AppError::BadRequest(
                    "A video is still processing. Wait for it to finish, then try again".into(),
                )),
                _ => Err(AppError::BadRequest(
                    "One of the files couldn't be processed. Remove it and upload it again".into(),
                )),
            }
        })
        .collect()
}
