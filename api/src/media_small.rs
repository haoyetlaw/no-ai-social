//! Goes through photos from before smaller versions were kept (migration 0280), one at a time, so
//! "Use less data" works for them too. Only adds a file next to each photo.
//! It ends by itself: new uploads are never added to the list.
use std::time::Duration;

use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::{content::Variant, error::AppResult, state::AppState};

/// The worker's answer. Without a `variant` there is none to be had: the photo is gone, can't be
/// read, or hardly gets smaller.
#[derive(Deserialize)]
struct Answer {
    state: String,
    variant: Option<Variant>,
}

pub fn spawn(s: AppState) {
    tokio::spawn(async move {
        // Let the worker start first.
        tokio::time::sleep(Duration::from_secs(20)).await;
        loop {
            match next(&s).await {
                Ok(true) => tokio::time::sleep(Duration::from_millis(200)).await,
                Ok(false) => match left(&s).await {
                    Ok(0) => return,
                    // The rest failed within the last hour.
                    _ => tokio::time::sleep(Duration::from_secs(600)).await,
                },
                Err(e) => {
                    tracing::warn!(
                        "making an older photo smaller failed, trying again in an hour: {e}"
                    );
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
            }
        }
    });
}

async fn left(s: &AppState) -> AppResult<i64> {
    Ok(sqlx::query_scalar("SELECT count(*) FROM media_small")
        .fetch_one(&s.db)
        .await?)
}

/// Does one photo. False when there is nothing to do right now.
async fn next(s: &AppState) -> AppResult<bool> {
    // Marked first, so several API instances don't take the same photo.
    let due: Option<(Uuid, String)> = sqlx::query_as(
        "UPDATE media_small x SET tried_at = now() FROM media m WHERE m.id = x.media_id AND x.media_id = ( \
           SELECT media_id FROM media_small WHERE tried_at IS NULL OR tried_at < now() - interval '1 hour' \
           ORDER BY tried_at NULLS FIRST, uploaded_at DESC LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING m.id, m.url",
    )
    .fetch_optional(&s.db)
    .await?;
    let Some((id, url)) = due else {
        return Ok(false);
    };
    let answer: Answer = s
        .http
        .post(format!("{}/media/small", s.config.worker_url))
        .json(&json!({ "url": url }))
        .timeout(Duration::from_secs(120))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    if answer.state == "unreadable" {
        tracing::warn!(url, "couldn't read an older photo to make it smaller");
    }
    let mut tx = s.db.begin().await?;
    if let Some(v) = answer.variant {
        // Nothing changes if the photo was deleted meanwhile: the worker then deletes both files.
        sqlx::query("UPDATE media SET variants = $2 WHERE id = $1 AND variants = '[]'")
            .bind(id)
            .bind(sqlx::types::Json([v]))
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM media_small WHERE media_id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(true)
}
