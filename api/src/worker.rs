//! Calls to the media worker that take one picture and answer with where it's stored.
use std::time::Duration;

use axum::body::Bytes;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    error::{AppError, AppResult},
    state::AppState,
};

/// Where a picture was stored, and what its file said about AI (see `MediaView::ai_label`).
#[derive(Deserialize)]
pub struct Stored {
    pub url: String,
    #[serde(default)]
    pub ai_label: String,
}

/// A picture from an upload form, with the name and type the browser gave it.
pub struct Picture {
    pub bytes: Bytes,
    pub name: String,
    pub mime: String,
}

/// Sends a picture to one of the worker's `/images/...` routes and returns its new address.
/// The worker refuses pictures that say AI made them.
/// `fallback` is what the person reads when the worker refuses it without saying why.
pub async fn store_picture(
    s: &AppState,
    route: &str,
    p: Picture,
    fallback: &str,
) -> AppResult<Stored> {
    let part = reqwest::multipart::Part::stream(p.bytes)
        .file_name(p.name)
        .mime_str(&p.mime)?;
    let res = s
        .http
        .post(format!("{}/images/{route}", s.config.worker_url))
        .multipart(reqwest::multipart::Form::new().part("file", part))
        .timeout(Duration::from_secs(45))
        .send()
        .await?;
    if res.status().is_server_error() {
        // The worker or the storage behind it is in trouble; the picture is fine.
        return Err(res
            .error_for_status()
            .err()
            .map(AppError::from)
            .unwrap_or_else(|| AppError::Internal(anyhow::anyhow!("worker failed"))));
    }
    let ok = res.status().is_success();
    let body = res.json::<Value>().await.unwrap_or_default();
    if !ok {
        return Err(AppError::BadRequest(
            body["detail"].as_str().unwrap_or(fallback).to_string(),
        ));
    }
    serde_json::from_value(body)
        .map_err(|e| AppError::Internal(anyhow::anyhow!("worker answer: {e}")))
}

/// Deletes stored files by address. The worker skips anything that isn't an upload.
pub async fn delete_files(s: &AppState, urls: &[String]) -> AppResult<()> {
    s.http
        .post(format!("{}/files/delete", s.config.worker_url))
        .json(&json!({ "urls": urls }))
        .timeout(Duration::from_secs(120))
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}
