//! Keeps the site usable while Redis is away. Rate limits, live events and ad pacing are
//! nice to have for a request, so they give up quickly instead of holding it up.
use std::{
    future::Future,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use redis::RedisResult;

const PATIENCE: Duration = Duration::from_secs(2);
/// After a failure, everyone skips Redis for this long, so requests don't queue up to fail.
const PAUSE_MS: u64 = 1000;

static PAUSED_UNTIL: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Runs a Redis command that the request can do without. None means Redis didn't answer.
pub async fn optional<T>(command: impl Future<Output = RedisResult<T>>) -> Option<T> {
    if now_ms() < PAUSED_UNTIL.load(Ordering::Relaxed) {
        return None;
    }
    let problem = match tokio::time::timeout(PATIENCE, command).await {
        Ok(Ok(v)) => return Some(v),
        Ok(Err(e)) => e.to_string(),
        Err(_) => "no answer".into(),
    };
    tracing::warn!("carrying on without Redis: {problem}");
    PAUSED_UNTIL.store(now_ms() + PAUSE_MS, Ordering::Relaxed);
    None
}
