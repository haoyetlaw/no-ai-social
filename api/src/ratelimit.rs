use crate::{error::AppError, state::AppState};

/// Fixed-window limit stored in Redis, shared by every API instance.
/// `key` names the bucket, such as "login:1.2.3.4".
pub async fn check(s: &AppState, key: &str, limit: u32, window_secs: u64) -> Result<(), AppError> {
    let mut r = s.redis.clone();
    let k = format!("rl:{key}");
    let (count,): (u32,) = redis::pipe()
        .atomic()
        .incr(&k, 1u32)
        .expire(&k, window_secs as i64)
        .ignore()
        .query_async(&mut r)
        .await?;
    // Local test runs create many accounts from one address.
    let limit = if s.config.dev_mode {
        limit.saturating_mul(20)
    } else {
        limit
    };
    if count > limit {
        return Err(AppError::TooManyRequests(
            "You're doing that too often. Try again in a little while".into(),
        ));
    }
    Ok(())
}
