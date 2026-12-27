//! Goes through videos and audio from before the worker removed the place and device they were
//! recorded with (migration 0113), one at a time. Each file is replaced under the same address.
//! It ends by itself: new uploads are never added to the list.
use std::time::Duration;

use serde_json::{json, Value};

use crate::{error::AppResult, state::AppState};

pub fn spawn(s: AppState) {
    tokio::spawn(async move {
        // Let the worker start first.
        tokio::time::sleep(Duration::from_secs(20)).await;
        loop {
            match next(&s).await {
                Ok(true) => tokio::time::sleep(Duration::from_millis(500)).await,
                Ok(false) => match left(&s).await {
                    Ok(0) => return,
                    // The rest failed within the last hour.
                    _ => tokio::time::sleep(Duration::from_secs(600)).await,
                },
                Err(e) => {
                    tracing::warn!("cleaning an older video failed, trying again in an hour: {e}");
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
            }
        }
    });
}

async fn left(s: &AppState) -> AppResult<i64> {
    Ok(sqlx::query_scalar("SELECT count(*) FROM media_scrub")
        .fetch_one(&s.db)
        .await?)
}

/// Cleans one file. False when there is nothing to do right now.
async fn next(s: &AppState) -> AppResult<bool> {
    // Marked first, so several API instances don't take the same file.
    let url: Option<String> = sqlx::query_scalar(
        "UPDATE media_scrub SET tried_at = now() WHERE url = ( \
           SELECT url FROM media_scrub WHERE tried_at IS NULL OR tried_at < now() - interval '1 hour' \
           ORDER BY tried_at NULLS FIRST LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING url",
    )
    .fetch_optional(&s.db)
    .await?;
    let Some(url) = url else { return Ok(false) };
    let res: Value = s
        .http
        .post(format!("{}/media/scrub", s.config.worker_url))
        .json(&json!({ "url": url }))
        .timeout(Duration::from_secs(900))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if res["state"] == "unreadable" {
        tracing::warn!(url, "couldn't read an older file to clean it");
    }
    sqlx::query("DELETE FROM media_scrub WHERE url = $1")
        .bind(&url)
        .execute(&s.db)
        .await?;
    Ok(true)
}
