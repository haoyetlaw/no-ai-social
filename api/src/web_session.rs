//! Keeps the web app's sign-in in a cookie that page scripts can't read.
//!
//! The web app sends `X-Human-Web: 1` with every request. When a sign-in route answers it with a
//! token, the token moves out of the answer into an HttpOnly cookie. The cookie only counts on
//! requests that carry the same header: other websites can't add it (browsers ask us first, and
//! we don't allow it), so they can't act as you through your cookie.
//!
//! Without the header nothing changes: scripts and other clients get the token in the answer and
//! send it as `Authorization: Bearer`.
use axum::{
    body::Body,
    extract::Request,
    http::{header, request::Parts, HeaderMap, HeaderName, HeaderValue},
    middleware::Next,
    response::Response,
};
use serde_json::Value;

use crate::auth::TOKEN_DAYS;

const COOKIE: &str = "human_session";
/// Tells a browser an admin has used before from a new one (see sign_in_alerts.rs). It stays
/// when they sign out, and signs nobody in.
const DEVICE_COOKIE: &str = "human_device";
const DEVICE_DAYS: i64 = 365;
const HEADER: &str = "x-human-web";

pub fn is_web_app(headers: &HeaderMap) -> bool {
    headers.contains_key(HEADER)
}

/// The sign-in token in the cookie, if the request comes from the web app.
pub fn token(parts: &Parts) -> Option<String> {
    read(parts, COOKIE)
}

/// What the browser was given the first time an admin signed in on it.
pub fn device(parts: &Parts) -> Option<String> {
    read(parts, DEVICE_COOKIE)
}

fn read(parts: &Parts, cookie: &str) -> Option<String> {
    if !is_web_app(&parts.headers) {
        return None;
    }
    parts
        .headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|c| c.trim().split_once('='))
        .find(|(name, value)| *name == cookie && !value.is_empty())
        .map(|(_, value)| value.to_string())
}

/// `secure` keeps the cookie off plain http. It follows the address the browser is really on, so
/// a home server opened at http://192.168… keeps working next to an https one.
fn cookie(name: &str, token: &str, max_age: i64, secure: bool) -> Option<HeaderValue> {
    let secure = if secure { "; Secure" } else { "" };
    HeaderValue::from_str(&format!(
        "{name}={token}; Path=/api; Max-Age={max_age}; HttpOnly; SameSite=Strict{secure}"
    ))
    .ok()
}

/// Middleware for the sign-in routes.
pub async fn use_cookie(req: Request, next: Next) -> Response {
    if !is_web_app(req.headers()) {
        return next.run(req).await;
    }
    let secure = req
        .headers()
        .get(header::ORIGIN)
        .is_some_and(|o| o.as_bytes().starts_with(b"https://"));
    let leaving = req.uri().path().contains("/logout");
    let mut res = next.run(req).await;
    if leaving {
        if let Some(c) = cookie(COOKIE, "", 0, secure) {
            res.headers_mut().append(header::SET_COOKIE, c);
        }
        // Photos and videos someone looked at stay in the browser's cache for hours otherwise.
        // Browsers only listen to this over https and on localhost.
        res.headers_mut().insert(
            HeaderName::from_static("clear-site-data"),
            HeaderValue::from_static("\"cache\""),
        );
        return res;
    }
    if !res.status().is_success() {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    // Answers from these routes are small and already in memory.
    let bytes = axum::body::to_bytes(body, usize::MAX)
        .await
        .unwrap_or_default();
    let Ok(Value::Object(mut answer)) = serde_json::from_slice(&bytes) else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    let Some(Value::String(token)) = answer.remove("token") else {
        return Response::from_parts(parts, Body::from(bytes));
    };
    let mut set = vec![cookie(COOKIE, &token, TOKEN_DAYS * 24 * 3600, secure)];
    if let Some(Value::String(device)) = answer.remove("device_token") {
        set.push(cookie(
            DEVICE_COOKIE,
            &device,
            DEVICE_DAYS * 24 * 3600,
            secure,
        ));
    }
    for c in set.into_iter().flatten() {
        parts.headers.append(header::SET_COOKIE, c);
    }
    parts.headers.remove(header::CONTENT_LENGTH);
    Response::from_parts(parts, Body::from(Value::Object(answer).to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(headers: &[(&str, &str)]) -> Parts {
        let mut r = Request::builder().uri("/api/me");
        for (k, v) in headers {
            r = r.header(*k, *v);
        }
        r.body(Body::empty()).unwrap().into_parts().0
    }

    #[test]
    fn the_cookie_needs_the_web_apps_header() {
        let c = ("cookie", "theme=dark; human_session=abc.def; x=1");
        assert_eq!(token(&parts(&[c])), None);
        assert_eq!(
            token(&parts(&[c, (HEADER, "1")])).as_deref(),
            Some("abc.def")
        );
        assert_eq!(
            token(&parts(&[(HEADER, "1"), ("cookie", "human_session=")])),
            None
        );
        assert_eq!(
            token(&parts(&[
                (HEADER, "1"),
                ("cookie", "not_human_session=abc")
            ])),
            None
        );
    }

    #[test]
    fn scripts_cannot_read_the_cookie() {
        let c = cookie(COOKIE, "t", 60, true).unwrap();
        let c = c.to_str().unwrap();
        for part in ["HttpOnly", "SameSite=Strict", "Secure", "Path=/api"] {
            assert!(c.contains(part));
        }
        assert!(!cookie(COOKIE, "t", 60, false)
            .unwrap()
            .to_str()
            .unwrap()
            .contains("Secure"));
    }
}
