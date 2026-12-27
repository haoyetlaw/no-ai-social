use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::{error::AppError, state::AppState};

/// Fixed-window limit stored in Redis, shared by every API instance.
/// `key` names the bucket, such as "login:1.2.3.4".
pub async fn check(s: &AppState, key: &str, limit: u32, window_secs: u64) -> Result<(), AppError> {
    if hit(s, key, limit, window_secs).await {
        Ok(())
    } else {
        Err(AppError::TooManyRequests(
            "You're doing that too often. Try again in a little while".into(),
        ))
    }
}

/// Counts one use of `key` and says whether it's still within the limit.
pub async fn hit(s: &AppState, key: &str, limit: u32, window_secs: u64) -> bool {
    // Local test runs create many accounts from one address.
    let limit = if s.config.dev_mode {
        limit.saturating_mul(20)
    } else {
        limit
    };
    let mut r = s.redis.clone();
    let k = format!("rl:{key}");
    // The window starts at the first use and isn't pushed back by later ones, so someone who
    // keeps trying is let in again once it ends.
    let counted: Result<(u32,), _> = redis::pipe()
        .atomic()
        .cmd("SET")
        .arg(&k)
        .arg(0)
        .arg("EX")
        .arg(window_secs)
        .arg("NX")
        .ignore()
        .incr(&k, 1u32)
        .query_async(&mut r)
        .await;
    let count = match counted {
        Ok((n,)) => n,
        Err(e) => {
            // Without Redis, each API instance counts for itself: limits still hold, and
            // people can still use the site.
            tracing::warn!("rate limit store unavailable, counting locally: {e}");
            LOCAL.lock().unwrap_or_else(|p| p.into_inner()).count(
                key,
                Duration::from_secs(window_secs),
                Instant::now(),
            )
        }
    };
    count <= limit
}

static LOCAL: std::sync::LazyLock<Mutex<Local>> = std::sync::LazyLock::new(Default::default);

/// Counters used while Redis is away.
#[derive(Default)]
struct Local(HashMap<String, (Instant, u32)>);

const MAX_LOCAL_KEYS: usize = 50_000;

impl Local {
    fn count(&mut self, key: &str, window: Duration, now: Instant) -> u32 {
        if self.0.len() >= MAX_LOCAL_KEYS {
            self.0.retain(|_, (ends, _)| *ends > now);
            if self.0.len() >= MAX_LOCAL_KEYS {
                self.0.clear();
            }
        }
        let slot = self.0.entry(key.to_string()).or_insert((now + window, 0));
        if slot.0 <= now {
            *slot = (now + window, 0);
        }
        slot.1 += 1;
        slot.1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_window_ends_even_if_you_keep_trying() {
        let mut l = Local::default();
        let t = Instant::now();
        let w = Duration::from_secs(10);
        assert_eq!(l.count("a", w, t), 1);
        assert_eq!(l.count("a", w, t + Duration::from_secs(9)), 2);
        assert_eq!(l.count("b", w, t + Duration::from_secs(9)), 1);
        assert_eq!(l.count("a", w, t + Duration::from_secs(10)), 1);
    }

    #[test]
    fn local_counters_stay_bounded() {
        let mut l = Local::default();
        let t = Instant::now();
        for i in 0..MAX_LOCAL_KEYS + 10 {
            l.count(&i.to_string(), Duration::from_secs(60), t);
        }
        assert!(l.0.len() <= MAX_LOCAL_KEYS);
    }
}
