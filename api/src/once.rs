//! Sending something twice without it happening twice.
//!
//! On a bad connection the answer to a request can get lost after the server did what was asked.
//! The app then can't know whether to ask again. So it sends a key of its own with everything that
//! makes something new (`X-Request-Key`), and the same key again when it retries: the server does
//! it once and gives the later tries the first one's answer.
//!
//! Answers are kept in Redis for two hours, so something unsent or deleted isn't kept there for
//! long. Without Redis, or without a key, requests go through as they are.
use std::time::Duration;

use axum::{
    body::Body,
    extract::{FromRequestParts, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
};
use sha2::{Digest, Sha256};
use tracing::Instrument;
use uuid::Uuid;

use crate::{auth::AuthUser, error::AppError, guard, state::AppState};

const HEADER: &str = "x-request-key";
/// How long an answer can be asked for again.
const KEEP_SECS: u64 = 2 * 3600;
/// Longer than a request may take, so a key is never free while its request is still running.
const BUSY_SECS: u64 = 90;
const BUSY: &str = "busy";
/// A try that arrives while the first is still running waits this long for its answer.
const WAITS: u32 = 40;
const WAIT: Duration = Duration::from_millis(250);
/// Answers are one post, comment or message. Anything bigger isn't worth keeping.
const MAX_ANSWER: usize = 256 * 1024;

/// The key the app gave this request, if any.
pub fn key_in(headers: &HeaderMap) -> Option<Uuid> {
    headers.get(HEADER)?.to_str().ok()?.parse().ok()
}

/// The key belongs to one person and one address, so it can't fetch the answer to anything else.
fn place(user: Uuid, path: &str, key: Uuid) -> String {
    let path = Sha256::digest(path.as_bytes());
    let short: String = path[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("once:{user}:{short}:{key}")
}

async fn look(s: &AppState, place: &str) -> Option<String> {
    let mut r = s.redis.clone();
    guard::optional(
        redis::cmd("GET")
            .arg(place)
            .query_async::<Option<String>>(&mut r),
    )
    .await?
}

async fn forget(s: &AppState, place: &str) {
    let mut r = s.redis.clone();
    guard::optional(redis::cmd("DEL").arg(place).query_async::<()>(&mut r)).await;
}

fn again(answer: String) -> Response {
    let json = HeaderValue::from_static("application/json");
    (StatusCode::OK, [(header::CONTENT_TYPE, json)], answer).into_response()
}

/// Middleware for the routes that make something new.
pub async fn only_once(State(s): State<AppState>, req: Request, next: Next) -> Response {
    let key = match key_in(req.headers()) {
        Some(key) if req.method() == Method::POST => key,
        _ => return next.run(req).await,
    };
    let (mut parts, body) = req.into_parts();
    // The same check the route makes: nobody gets an answer kept for someone who's logged out since.
    let user = match AuthUser::from_request_parts(&mut parts, &s).await {
        Ok(user) => user.id,
        Err(e) => return e.into_response(),
    };
    let place = place(user, parts.uri.path(), key);
    let req = Request::from_parts(parts, body);

    let mut r = s.redis.clone();
    let mut claim = redis::cmd("SET");
    claim
        .arg(&place)
        .arg(BUSY)
        .arg("NX")
        .arg("EX")
        .arg(BUSY_SECS);
    match guard::optional(claim.query_async::<Option<String>>(&mut r)).await {
        None => return next.run(req).await, // no Redis
        Some(Some(_)) => {}
        Some(None) => {
            for _ in 0..WAITS {
                match look(&s, &place).await {
                    Some(answer) if answer != BUSY => return again(answer),
                    Some(_) => tokio::time::sleep(WAIT).await,
                    None => break, // the first try failed: the app asks once more
                }
            }
            return AppError::Unavailable(
                "That isn't working right now. Try again in a moment".into(),
            )
            .into_response();
        }
    }

    // Goes on when the connection drops halfway, so the key always ends up with an answer.
    let run = tokio::spawn(
        async move {
            let res = next.run(req).await;
            if !res.status().is_success() {
                forget(&s, &place).await; // nothing was made: the next try is a new one
                return res;
            }
            let (parts, body) = res.into_parts();
            let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await else {
                return AppError::Internal(anyhow::anyhow!("couldn't read an answer to keep it"))
                    .into_response();
            };
            let mut r = s.redis.clone();
            let mut keep = redis::cmd("SET");
            // Too big to keep: a later try learns that it was done, without the details.
            let answer: &[u8] = if bytes.len() > MAX_ANSWER {
                b"{}"
            } else {
                &bytes
            };
            keep.arg(&place).arg(answer).arg("EX").arg(KEEP_SECS);
            guard::optional(keep.query_async::<()>(&mut r)).await;
            Response::from_parts(parts, Body::from(bytes))
        }
        .in_current_span(),
    );
    run.await
        .unwrap_or_else(|e| AppError::Internal(e.into()).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_only_counts_for_its_person_and_address() {
        let (ann, bo, key) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let at = place(ann, "/posts", key);
        assert_eq!(at, place(ann, "/posts", key));
        assert_ne!(at, place(bo, "/posts", key));
        assert_ne!(at, place(ann, "/stories", key));
        assert_ne!(at, place(ann, "/posts", Uuid::now_v7()));
    }

    #[test]
    fn only_a_real_key_is_a_key() {
        let mut h = HeaderMap::new();
        assert_eq!(key_in(&h), None);
        h.insert(HEADER, HeaderValue::from_static("abc"));
        assert_eq!(key_in(&h), None);
        let key = Uuid::now_v7();
        h.insert(HEADER, key.to_string().parse().unwrap());
        assert_eq!(key_in(&h), Some(key));
    }
}
