//! Image stickers: make your own from a picture, use anyone's, and keep
//! other people's in your tray.
use axum::{
    extract::{Multipart, Path, Query, State},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    ratelimit,
    state::AppState,
};

const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_PER_USER: i64 = 300;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/stickers", get(list).post(create))
        .route("/stickers/{id}", delete(remove))
        .route("/stickers/{id}/save", post(save).delete(unsave))
}

#[derive(Serialize, sqlx::FromRow)]
pub struct Sticker {
    id: Uuid,
    url: String,
    name: String,
    owner: String,
    mine: bool,
    saved: bool,
    use_count: i32,
    created_at: DateTime<Utc>,
}

const COLS: &str = "s.id, s.url, s.name, u.username::text AS owner, s.owner_id = $1 AS mine, \
     EXISTS (SELECT 1 FROM sticker_saves v WHERE v.user_id = $1 AND v.sticker_id = s.id) AS saved, s.use_count, s.created_at";

#[derive(Deserialize)]
struct ListQuery {
    /// "mine" (made or kept by you) or "all" (everyone's, most used first).
    #[serde(default)]
    scope: String,
    #[serde(default)]
    q: String,
    #[serde(default)]
    offset: i64,
}

async fn list(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<ListQuery>,
) -> AppResult<Json<Vec<Sticker>>> {
    let like = format!(
        "%{}%",
        q.q.trim()
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let (filter, order) = if q.scope == "mine" {
        (
            "(s.owner_id = $1 OR EXISTS (SELECT 1 FROM sticker_saves v WHERE v.user_id = $1 AND v.sticker_id = s.id))",
            "s.created_at DESC",
        )
    } else {
        ("TRUE", "s.use_count DESC, s.created_at DESC")
    };
    let rows = sqlx::query_as::<_, Sticker>(&format!(
        "SELECT {COLS} FROM stickers s JOIN users u ON u.id = s.owner_id \
         WHERE {filter} AND u.status = 'active' AND NOT is_blocked($1, s.owner_id) \
           AND ($2 = '%%' OR s.name ILIKE $2 OR u.username::text ILIKE $2) \
         ORDER BY {order} LIMIT 60 OFFSET $3"
    ))
    .bind(user.id)
    .bind(like)
    .bind(q.offset.max(0))
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

/// Upload a picture to turn into a sticker. Multipart `file`, optional `name`.
async fn create(
    State(s): State<AppState>,
    user: AuthUser,
    mut mp: Multipart,
) -> AppResult<Json<Sticker>> {
    ratelimit::check(&s, &format!("sticker:{}", user.id), 60, 3600).await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM stickers WHERE owner_id = $1")
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    if count >= MAX_PER_USER {
        return Err(AppError::BadRequest(format!(
            "You can make up to {MAX_PER_USER} stickers"
        )));
    }
    let (mut file, mut name) = (None, String::new());
    while let Some(field) = mp
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        match field.name() {
            Some("file") => {
                let fname = field.file_name().unwrap_or("sticker.png").to_string();
                let mime = field
                    .content_type()
                    .unwrap_or("application/octet-stream")
                    .to_string();
                let bytes = field
                    .bytes()
                    .await
                    .map_err(|e| AppError::BadRequest(e.to_string()))?;
                if bytes.len() > MAX_BYTES {
                    return Err(AppError::BadRequest("Stickers can be at most 8 MB".into()));
                }
                file = Some((bytes.to_vec(), fname, mime));
            }
            Some("name") => {
                name = field
                    .text()
                    .await
                    .unwrap_or_default()
                    .trim()
                    .chars()
                    .take(40)
                    .collect();
            }
            _ => {}
        }
    }
    let (bytes, fname, mime) =
        file.ok_or_else(|| AppError::BadRequest("Choose a picture".into()))?;
    if !mime.starts_with("image/") {
        return Err(AppError::BadRequest(
            "Stickers are made from pictures".into(),
        ));
    }
    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(fname)
        .mime_str(&mime)?;
    let res = s
        .http
        .post(format!("{}/images/sticker", s.config.worker_url))
        .multipart(reqwest::multipart::Form::new().part("file", part))
        .send()
        .await?;
    if !res.status().is_success() {
        let detail = res
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v["detail"].as_str().map(String::from));
        return Err(AppError::BadRequest(
            detail.unwrap_or_else(|| "Could not make that sticker".into()),
        ));
    }
    let body: Value = res.json().await?;
    let url = body["url"]
        .as_str()
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("worker gave no url")))?;
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO stickers (id, owner_id, url, name) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(user.id)
        .bind(url)
        .bind(&name)
        .execute(&s.db)
        .await?;
    one(&s, user.id, id).await.map(Json)
}

async fn one(s: &AppState, viewer: Uuid, id: Uuid) -> AppResult<Sticker> {
    sqlx::query_as::<_, Sticker>(&format!(
        "SELECT {COLS} FROM stickers s JOIN users u ON u.id = s.owner_id WHERE s.id = $2"
    ))
    .bind(viewer)
    .bind(id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That sticker is gone".into()))
}

/// The URL to send for a sticker, counting the use.
pub async fn use_sticker(s: &AppState, viewer: Uuid, id: Uuid) -> AppResult<String> {
    let url: Option<String> = sqlx::query_scalar(
        "UPDATE stickers st SET use_count = use_count + 1 FROM users u \
         WHERE st.id = $1 AND u.id = st.owner_id AND u.status = 'active' AND NOT is_blocked($2, st.owner_id) RETURNING st.url",
    )
    .bind(id)
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    url.ok_or_else(|| AppError::NotFound("That sticker is gone".into()))
}

/// Delete your own sticker (or, for admins, anyone's).
async fn remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let n = sqlx::query("DELETE FROM stickers WHERE id = $1 AND (owner_id = $2 OR $3)")
        .bind(id)
        .bind(user.id)
        .bind(user.role == "admin")
        .execute(&s.db)
        .await?
        .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound("That isn't your sticker".into()));
    }
    Ok(Json(json!({ "deleted": true })))
}

async fn save(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Sticker>> {
    one(&s, user.id, id).await?;
    sqlx::query(
        "INSERT INTO sticker_saves (user_id, sticker_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    )
    .bind(user.id)
    .bind(id)
    .execute(&s.db)
    .await?;
    one(&s, user.id, id).await.map(Json)
}

async fn unsave(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM sticker_saves WHERE user_id = $1 AND sticker_id = $2")
        .bind(user.id)
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "saved": false })))
}
