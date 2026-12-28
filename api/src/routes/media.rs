//! Uploads: photos, videos and audio clips.
//!
//! The file streams through to the Python worker without being held in memory here.
//! Photos and audio come back converted. Videos convert in the background: the upload
//! answers with `status: "processing"`, and the app asks `GET /media/{id}` until the
//! video is `ready` (or `failed`). Only ready media can go into a post, story, comment or message.
use std::{task::Poll, time::Duration};

use axum::{
    body::{Body, Bytes},
    extract::{multipart::Field, DefaultBodyLimit, Multipart, Path, Query, Request, State},
    middleware::map_request,
    routing::{get, post},
    Json, Router,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content::{MediaView, Variant},
    error::{AppError, AppResult},
    ratelimit,
    state::AppState,
    worker::{self, Picture},
};

/// Long-form videos: up to an hour and 1 GB, plus room for the form around the file.
pub const MAX_MEDIA_BYTES: usize = 1100 * 1024 * 1024;
pub const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
/// How long an upload waits for a video to convert before answering "processing".
/// Short clips (voice notes, most phone videos) are done well within it.
const WAIT_FOR_VIDEO: Duration = Duration::from_secs(20);

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/media",
            post(upload_media)
                .layer(DefaultBodyLimit::max(MAX_MEDIA_BYTES))
                .layer(map_request(in_turns)),
        )
        .route("/media/{id}", get(media_status))
        .route(
            "/media/{id}/edit",
            post(edit_video).layer(DefaultBodyLimit::max(MAX_OVERLAY_CHARS + 64 * 1024)),
        )
        .route(
            "/media/{id}/cover",
            post(set_cover).layer(DefaultBodyLimit::max(MAX_COVER_BYTES + 64 * 1024)),
        )
}

/// A video's own cover picture (a frame the person picked, or a photo).
const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;

/// The words someone put on a video: a see-through PNG of at most 3 MB, in base64.
const MAX_OVERLAY_CHARS: usize = 4 * 1024 * 1024;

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
    /// See `MediaView::ai_label`.
    #[serde(default)]
    ai_label: String,
}

/// The stronger of two AI labels.
fn stronger(a: &str, b: &str) -> &'static str {
    match (a, b) {
        ("generated", _) | (_, "generated") => "generated",
        ("edited", _) | (_, "edited") => "edited",
        _ => "",
    }
}

/// Refuses files that say themselves that AI made them. Called where something is shown to
/// others as someone's own work. Reports and support tickets still take them, as evidence.
pub fn refuse_generated(media: &[MediaView]) -> AppResult<()> {
    media.iter().try_for_each(|m| refuse_label(&m.ai_label))
}

pub fn refuse_label(label: &str) -> AppResult<()> {
    if label == "generated" {
        return Err(AppError::BadRequest(
            "This file says AI made it, and Human is for things people made. If that's wrong, write to us from Help".into(),
        ));
    }
    Ok(())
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

pub fn worker_error(body: Option<Value>, fallback: &str) -> AppError {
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

/// How much of an upload the form reader may take in one go.
const TURN_BYTES: usize = 512 * 1024;

/// The form reader keeps reading for as long as bytes are waiting, and holds all of it in memory. From
/// a fast connection that's the whole video. This pauses the body after every `TURN_BYTES`, so what
/// was read goes on to the worker before more is taken.
pub async fn in_turns(req: Request) -> Request {
    req.map(|body| {
        let mut body = body.into_data_stream();
        let mut taken = 0;
        Body::from_stream(futures::stream::poll_fn(move |cx| {
            if taken >= TURN_BYTES {
                taken = 0;
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            let next = body.poll_next_unpin(cx);
            if let Poll::Ready(Some(Ok(chunk))) = &next {
                taken += chunk.len();
            }
            next
        }))
    })
}

/// Streams one form field to a worker route. Returns the worker's answer and the file's size.
pub async fn stream_to_worker(
    s: &AppState,
    mut field: Field<'_>,
    route: &str,
    max: u64,
) -> AppResult<(Value, u64)> {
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
        .post(format!("{}{route}", s.config.worker_url))
        .multipart(reqwest::multipart::Form::new().part("file", part))
        .timeout(Duration::from_secs(1800))
        .send();
    // Read the browser's bytes and pass them on as they arrive.
    let pump = async move {
        let mut size: u64 = 0;
        loop {
            match field.chunk().await {
                Ok(Some(chunk)) => {
                    size += chunk.len() as u64;
                    if size > max {
                        let _ = tx.send(Err(std::io::Error::other("too large"))).await;
                        return Err(AppError::BadRequest(format!(
                            "That file is too big. The limit is {mb} MB",
                            mb = max / 1024 / 1024
                        )));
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
    "id, media_type, url, thumb_url, width, height, duration_ms, captured_live, ai_label, variants";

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
         width = $5, height = $6, duration_ms = $7, variants = $8, \
         ai_label = CASE WHEN $9 = '' THEN ai_label ELSE $9 END WHERE id = $1",
    )
    .bind(id)
    .bind(&p.media_type)
    .bind(&p.url)
    .bind(&p.thumb_url)
    .bind(p.width)
    .bind(p.height)
    .bind(p.duration_ms)
    .bind(sqlx::types::Json(&p.variants))
    .bind(stronger(&p.ai_label, ""))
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
    let j = match ask_job(s, &job).await {
        Ok(j) => j,
        // The worker may be restarting. The video stays "processing"; the app asks again.
        Err(e) => {
            tracing::warn!("couldn't ask about a video: {e}");
            return Ok(0.0);
        }
    };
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
            row.media.ai_label = stronger(&p.ai_label, &row.media.ai_label).into();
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
    sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS}, status, job_id, error FROM media WHERE id = $1 AND owner_id = $2"
    )))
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
pub struct UploadQuery {
    /// Seconds to wait for a video to convert before answering "processing" (0 to 20, default 20).
    wait: Option<u64>,
}

/// Uploads one photo, video or audio clip. Send `capture` (a camera ticket) before `file`.
/// `ai_label` is what the original said, when the app made the photo smaller before sending it.
async fn upload_media(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<UploadQuery>,
    mut form: Multipart,
) -> AppResult<Json<UploadView>> {
    ratelimit::check(&s, &format!("upload:{}", user.id), 200, 3600).await?;
    let mut captured_live = false;
    let mut label = String::new();
    let mut answer: Option<(Value, u64)> = None;
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        match field.name() {
            Some("file") if answer.is_none() => {
                answer = Some(stream_to_worker(&s, field, "/media/process", MAX_FILE_BYTES).await?)
            }
            Some("ai_label") => label = field.text().await.unwrap_or_default(),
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
    let id = save(&s, user.id, body, size, captured_live, &label).await?;
    Ok(Json(settle(&s, user.id, id, &q).await?))
}

/// Notes down what the worker made of a file (or the job that is converting it) as an upload.
pub async fn save(
    s: &AppState,
    owner: Uuid,
    body: Value,
    size: u64,
    captured_live: bool,
    label: &str,
) -> AppResult<Uuid> {
    let id = Uuid::now_v7();

    let Some(job) = body["job"].as_str().map(String::from) else {
        // Converted already.
        let p: Processed = serde_json::from_value(body)
            .map_err(|e| AppError::Internal(anyhow::anyhow!("worker answer: {e}")))?;
        if captured_live && p.media_type != "image" {
            return Err(AppError::BadRequest("The camera only takes photos".into()));
        }
        sqlx::query(
            "INSERT INTO media (id, owner_id, media_type, url, thumb_url, width, height, duration_ms, captured_live, size_bytes, ai_label, variants) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
        )
        .bind(id)
        .bind(owner)
        .bind(&p.media_type)
        .bind(&p.url)
        .bind(&p.thumb_url)
        .bind(p.width)
        .bind(p.height)
        .bind(p.duration_ms)
        .bind(captured_live)
        .bind(size as i64)
        .bind(stronger(&p.ai_label, label))
        .bind(sqlx::types::Json(&p.variants))
        .execute(&s.db)
        .await?;
        return Ok(id);
    };

    if captured_live {
        return Err(AppError::BadRequest("The camera only takes photos".into()));
    }
    sqlx::query(
        "INSERT INTO media (id, owner_id, media_type, url, status, job_id, size_bytes, ai_label) \
         VALUES ($1, $2, 'video', '', 'processing', $3, $4, $5)",
    )
    .bind(id)
    .bind(owner)
    .bind(&job)
    .bind(size as i64)
    .bind(stronger(label, ""))
    .execute(&s.db)
    .await?;
    Ok(id)
}

/// The upload as it is after a short wait for its conversion.
pub async fn settle(s: &AppState, owner: Uuid, id: Uuid, q: &UploadQuery) -> AppResult<UploadView> {
    // Most clips convert in seconds; wait a little so they come back ready.
    let wait = q.wait.map_or(WAIT_FOR_VIDEO, |w| {
        Duration::from_secs(w).min(WAIT_FOR_VIDEO)
    });
    let started = tokio::time::Instant::now();
    let mut row = load(s, owner, id).await?;
    let mut progress = 0.0;
    while row.status == "processing" && started.elapsed() < wait {
        tokio::time::sleep(Duration::from_millis(400)).await;
        progress = refresh(s, &mut row).await?;
    }
    if row.status == "failed" {
        return Err(AppError::BadRequest(row.error));
    }
    Ok(view(row, progress))
}

/// A crop, as shares (0 to 1) of the picture as it's shown.
#[derive(Deserialize, Serialize, Clone, Copy)]
struct Crop {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

#[derive(Deserialize)]
struct EditBody {
    /// Where the kept part starts and ends, in ms of the uploaded video. No end means the end.
    #[serde(default)]
    start_ms: i64,
    end_ms: Option<i64>,
    crop: Option<Crop>,
    /// Clockwise degrees: 0, 90, 180 or 270. Comes before the flip and the crop.
    #[serde(default)]
    turn: i32,
    #[serde(default)]
    flip: bool,
    /// Leaves the sound out.
    #[serde(default)]
    mute: bool,
    /// A see-through PNG in base64 with the person's words, laid over the finished picture.
    overlay: Option<String>,
}

/// Checks an edit before the worker is asked. Returns a message for the person if it's wrong.
fn check_edit(e: &EditBody, duration_ms: Option<i32>) -> Result<(), &'static str> {
    let end = e.end_ms.or(duration_ms.map(i64::from)).unwrap_or(i64::MAX);
    if e.start_ms < 0 || end - e.start_ms < 500 {
        return Err("Keep at least half a second of the video");
    }
    if ![0, 90, 180, 270].contains(&e.turn) {
        return Err("Videos turn in quarters");
    }
    if e.overlay
        .as_ref()
        .is_some_and(|o| o.len() > MAX_OVERLAY_CHARS)
    {
        return Err("We couldn't put the text on that video");
    }
    if let Some(c) = e.crop {
        let fits = [c.x, c.y, c.w, c.h].iter().all(|v| v.is_finite())
            && c.x >= 0.0
            && c.y >= 0.0
            && (0.05..=1.0).contains(&c.w)
            && (0.05..=1.0).contains(&c.h)
            && c.x + c.w <= 1.001
            && c.y + c.h <= 1.001;
        if !fits {
            return Err("That crop doesn't fit the video");
        }
    }
    Ok(())
}

/// Trims, turns, crops, mutes or writes on one of your uploaded videos. The answer is a new upload, converting in the
/// background like any video; the original stays as it was, so the editor can start over from it.
async fn edit_video(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Query(q): Query<UploadQuery>,
    Json(body): Json<EditBody>,
) -> AppResult<Json<UploadView>> {
    ratelimit::check(&s, &format!("upload:{}", user.id), 200, 3600).await?;
    let source = load(&s, user.id, id).await?;
    if source.media.media_type != "video" {
        return Err(AppError::BadRequest("Only videos can be trimmed".into()));
    }
    if source.status != "ready" {
        return Err(AppError::BadRequest(
            "The video is still processing. Try again when it's ready".into(),
        ));
    }
    check_edit(&body, source.media.duration_ms).map_err(|m| AppError::BadRequest(m.into()))?;
    let res = s
        .http
        .post(format!("{}/media/edit", s.config.worker_url))
        .json(&serde_json::json!({
            "url": source.media.url,
            "start_ms": body.start_ms,
            "end_ms": body.end_ms,
            "crop": body.crop,
            "turn": body.turn,
            "flip": body.flip,
            "mute": body.mute,
            "overlay": body.overlay,
        }))
        .timeout(Duration::from_secs(20))
        .send()
        .await?;
    let ok = res.status().is_success();
    let answer = res.json::<Value>().await.ok();
    if !ok {
        return Err(worker_error(answer, "We couldn't edit that video"));
    }
    let job = answer
        .and_then(|v| v["job"].as_str().map(String::from))
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("worker gave no job")))?;
    let new_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO media (id, owner_id, media_type, url, status, job_id, ai_label) \
         SELECT $1, $2, 'video', '', 'processing', $3, \
                CASE WHEN ai_label_from_cover THEN '' ELSE ai_label END FROM media WHERE id = $4",
    )
    .bind(new_id)
    .bind(user.id)
    .bind(&job)
    // The edited copy no longer says it itself. It gets a cover of its own.
    .bind(id)
    .execute(&s.db)
    .await?;
    let wait = q.wait.map_or(Duration::from_secs(3), |w| {
        Duration::from_secs(w).min(WAIT_FOR_VIDEO)
    });
    let started = tokio::time::Instant::now();
    let mut row = load(&s, user.id, new_id).await?;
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

/// Sets a video's cover: send a picture as `file` (a frame from the video, or a photo).
/// `ai_label` is what the original said, when the app cropped the picture before sending it.
async fn set_cover(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    mut form: Multipart,
) -> AppResult<Json<UploadView>> {
    ratelimit::check(&s, &format!("upload:{}", user.id), 200, 3600).await?;
    let row = load(&s, user.id, id).await?;
    if row.media.media_type != "video" || row.status != "ready" {
        return Err(AppError::BadRequest(
            "Covers can be set on a video once it's ready".into(),
        ));
    }
    let mut file: Option<Picture> = None;
    let mut label = String::new();
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        if field.name() == Some("ai_label") {
            label = field.text().await.unwrap_or_default();
        } else if field.name() == Some("file") {
            let name = field.file_name().unwrap_or("cover.jpg").to_string();
            let mime = field.content_type().unwrap_or("image/jpeg").to_string();
            let bytes = field
                .bytes()
                .await
                .map_err(|e| AppError::BadRequest(e.to_string()))?;
            if bytes.len() > MAX_COVER_BYTES {
                return Err(AppError::BadRequest("Covers can be at most 8 MB".into()));
            }
            file = Some(Picture { bytes, name, mime });
        }
    }
    let file = file.ok_or_else(|| AppError::BadRequest("Choose a picture for the cover".into()))?;
    if !file.mime.starts_with("image/") {
        return Err(AppError::BadRequest("A cover must be a picture".into()));
    }
    refuse_label(&label)?;
    let made = worker::store_picture(&s, "cover", file, "We couldn't use that picture").await?;
    // A cover edited with AI marks the video, until it gets another cover.
    sqlx::query(
        "UPDATE media SET thumb_url = $3, \
         ai_label = CASE WHEN ai_label <> '' AND NOT ai_label_from_cover THEN ai_label ELSE $4 END, \
         ai_label_from_cover = $4 <> '' AND (ai_label = '' OR ai_label_from_cover) \
         WHERE id = $1 AND owner_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .bind(&made.url)
    .bind(stronger(&made.ai_label, &label))
    .execute(&s.db)
    .await?;
    Ok(Json(view(load(&s, user.id, id).await?, 1.0)))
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
    let mut rows = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS}, status, job_id, error FROM media WHERE owner_id = $1 AND id = ANY($2)"
    )))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(start_ms: i64, end_ms: Option<i64>, crop: Option<(f64, f64, f64, f64)>) -> EditBody {
        EditBody {
            start_ms,
            end_ms,
            crop: crop.map(|(x, y, w, h)| Crop { x, y, w, h }),
            turn: 0,
            flip: false,
            mute: false,
            overlay: None,
        }
    }

    #[test]
    fn the_stronger_label_wins() {
        assert_eq!(stronger("", ""), "");
        assert_eq!(stronger("edited", ""), "edited");
        assert_eq!(stronger("edited", "generated"), "generated");
        assert_eq!(stronger("", "anything else"), "");
    }

    #[test]
    fn edits_are_checked() {
        assert!(check_edit(&edit(0, Some(2000), None), Some(5000)).is_ok());
        assert!(check_edit(&edit(4800, None, None), Some(5000)).is_err());
        assert!(check_edit(&edit(1000, Some(1200), None), Some(5000)).is_err());
        assert!(check_edit(&edit(-1, None, None), Some(5000)).is_err());
        assert!(check_edit(&edit(0, None, Some((0.5, 0.0, 0.28, 1.0))), Some(5000)).is_ok());
        assert!(check_edit(&edit(0, None, Some((0.5, 0.0, 0.6, 1.0))), Some(5000)).is_err());
        assert!(check_edit(&edit(0, None, Some((0.0, 0.0, 0.01, 1.0))), None).is_err());
        let turned = |turn| EditBody {
            turn,
            ..edit(0, None, None)
        };
        assert!(check_edit(&turned(270), None).is_ok());
        assert!(check_edit(&turned(45), None).is_err());
        assert!(check_edit(&edit(0, None, Some((f64::NAN, 0.0, 0.5, 1.0))), None).is_err());
    }
}
