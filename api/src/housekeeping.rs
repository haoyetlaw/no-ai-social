//! Hourly cleanup: old sessions, uploads nobody used, files nothing points to any more,
//! and support tickets nobody came back to. Unsent messages are erased, and emails about
//! suspensions and bans sent, every few seconds, along with scheduled posts and view counts. Every step can run on several API instances at once.
use std::time::Duration;

use uuid::Uuid;

use crate::{error::AppResult, media_scrub, media_small, routes, state::AppState, worker};

/// Files removed per run at most, so a big account's deletion is spread out.
const FILE_BATCHES: usize = 20;
const FILE_BATCH: i64 = 200;

pub fn spawn(s: AppState) {
    media_scrub::spawn(s.clone());
    media_small::spawn(s.clone());
    let often = s.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(10));
        loop {
            tick.tick().await;
            if let Err(e) = routes::messages::purge_unsent(&often).await {
                tracing::warn!("erasing unsent messages failed, trying again soon: {e}");
            }
            if let Err(e) = routes::posts::publish_due(&often).await {
                tracing::warn!("publishing scheduled posts failed, trying again soon: {e}");
            }
            if let Err(e) = routes::numbers::store_views(&often).await {
                tracing::warn!("storing view counts failed, trying again soon: {e}");
            }
            if let Err(e) = routes::decisions::send_emails(&often).await {
                tracing::warn!("sending moderation emails failed: {e}");
            }
        }
    });
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(3600));
        loop {
            tick.tick().await;
            run(&s).await;
        }
    });
}

async fn run(s: &AppState) {
    // One failing step doesn't stop the others.
    let mut done = vec![];
    for (what, res) in [
        ("sessions", old_sessions(s).await),
        ("uploads", unused_uploads(s).await),
        ("too young", routes::birthday::sweep(s).await),
        ("help searches", old_help_searches(s).await),
        ("files", files(s).await),
        ("device codes", routes::device_links::sweep(s).await),
        ("known devices", old_devices(s).await),
        ("encrypted files", routes::sealed::sweep(s).await),
        ("unfinished uploads", routes::uploads::sweep(s).await),
    ] {
        match res {
            Ok(n) => done.push(format!("{what}: {n}")),
            Err(e) => tracing::warn!("housekeeping: cleaning {what} failed: {e}"),
        }
    }
    if let Err(e) = routes::support::close_stale(s).await {
        tracing::warn!("closing old support tickets failed: {e}");
    }
    tracing::info!(removed = done.join(", "), "housekeeping done");
}

async fn old_sessions(s: &AppState) -> AppResult<u64> {
    Ok(sqlx::query(
        "DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < now() - interval '30 days') \
         OR last_seen < now() - interval '60 days'",
    )
    .execute(&s.db)
    .await?
    .rows_affected())
}

/// Browsers an admin hasn't signed in from for a year: the next time counts as new.
async fn old_devices(s: &AppState) -> AppResult<u64> {
    Ok(
        sqlx::query("DELETE FROM known_devices WHERE last_seen < now() - interval '1 year'")
            .execute(&s.db)
            .await?
            .rows_affected(),
    )
}

/// Uploads nothing uses after two days. Every table with a `media_id` must be listed here:
/// some of them delete their row along with the upload.
async fn unused_uploads(s: &AppState) -> AppResult<u64> {
    Ok(sqlx::query(
        "DELETE FROM media m WHERE m.created_at < now() - interval '2 days' \
         AND NOT EXISTS (SELECT 1 FROM post_media WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM post_process WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM stories WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM comments WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM messages WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM support_messages WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM reports WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM stickers WHERE media_id = m.id) \
         AND NOT EXISTS (SELECT 1 FROM ads WHERE media_url IN (m.url, m.thumb_url)) \
         AND NOT EXISTS (SELECT 1 FROM highlights WHERE cover_url IN (m.url, m.thumb_url))",
    )
    .execute(&s.db)
    .await?
    .rows_affected())
}

async fn old_help_searches(s: &AppState) -> AppResult<u64> {
    Ok(
        sqlx::query("DELETE FROM help_searches WHERE created_at < now() - interval '90 days'")
            .execute(&s.db)
            .await?
            .rows_affected(),
    )
}

/// Deletes stored files whose rows are gone (see migration 0040). Anything still shown
/// somewhere, such as a photo sent in a chat before its sender deleted their account, stays
/// and is looked at again a week later.
async fn files(s: &AppState) -> AppResult<u64> {
    let mut removed = 0;
    for _ in 0..FILE_BATCHES {
        let due: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT id, url FROM media_trash WHERE due_at < now() ORDER BY due_at LIMIT $1",
        )
        .bind(FILE_BATCH)
        .fetch_all(&s.db)
        .await?;
        if due.is_empty() {
            break;
        }
        let urls: Vec<&str> = due.iter().map(|(_, u)| u.as_str()).collect();
        let in_use: Vec<String> = sqlx::query_scalar(
            "SELECT url FROM media WHERE url = ANY($1) \
             UNION SELECT thumb_url FROM media WHERE thumb_url = ANY($1) \
             UNION SELECT v->>'url' FROM media, jsonb_array_elements(variants) v WHERE v->>'url' = ANY($1) \
             UNION SELECT avatar_url FROM users WHERE avatar_url = ANY($1) \
             UNION SELECT attachment_url FROM messages WHERE attachment_url = ANY($1) \
             UNION SELECT attachment_url FROM comments WHERE attachment_url = ANY($1) \
             UNION SELECT url FROM stickers WHERE url = ANY($1) \
             UNION SELECT cover_url FROM highlights WHERE cover_url = ANY($1) \
             UNION SELECT media_url FROM ads WHERE media_url = ANY($1)",
        )
        .bind(&urls)
        .fetch_all(&s.db)
        .await?;
        let (keep, drop): (Vec<_>, Vec<_>) = due.iter().partition(|(_, u)| in_use.contains(u));
        if !drop.is_empty() {
            let gone: Vec<String> = drop.iter().map(|(_, u)| u.clone()).collect();
            worker::delete_files(s, &gone).await?;
        }
        sqlx::query("DELETE FROM media_trash WHERE id = ANY($1)")
            .bind(drop.iter().map(|(id, _)| *id).collect::<Vec<_>>())
            .execute(&s.db)
            .await?;
        sqlx::query("UPDATE media_trash SET due_at = now() + interval '7 days' WHERE id = ANY($1)")
            .bind(keep.iter().map(|(id, _)| *id).collect::<Vec<_>>())
            .execute(&s.db)
            .await?;
        removed += drop.len() as u64;
    }
    Ok(removed)
}
