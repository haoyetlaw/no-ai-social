//! GIF search for comments and messages. Uses GIPHY when GIPHY_API_KEY is set,
//! otherwise a small set of sample GIFs that the media worker generates.
use std::time::Duration;

use axum::{
    extract::{Query, State},
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{auth::AuthUser, error::AppResult, ratelimit, state::AppState};

/// Names of the sample GIFs made by worker/app/samples.py.
pub const SAMPLES: &[&str] = &[
    "hello", "lol", "wow", "yes", "no", "love", "party", "thanks", "sad", "cool", "omg", "bye",
];

pub fn router() -> Router<AppState> {
    Router::new().route("/gifs/search", get(search))
}

/// Only GIFs from our storage or GIPHY's CDN can be attached.
pub fn allowed_gif_url(url: &str) -> bool {
    let ok_prefix = [
        "/media/gifs/",
        "https://media.giphy.com/",
        "https://i.giphy.com/",
    ];
    let giphy_n = url.starts_with("https://media")
        && url
            .split('/')
            .nth(2)
            .is_some_and(|h| h.ends_with(".giphy.com"));
    (ok_prefix.iter().any(|p| url.starts_with(p)) || giphy_n)
        && !url.contains("..")
        && url.len() < 500
}

#[derive(Deserialize)]
struct Q {
    #[serde(default)]
    q: String,
}

async fn giphy(s: &AppState, key: &str, term: &str) -> Result<Vec<Value>, reqwest::Error> {
    let path = if term.is_empty() {
        "trending"
    } else {
        "search"
    };
    let mut params = vec![("api_key", key), ("limit", "24"), ("rating", "pg-13")];
    if !term.is_empty() {
        params.push(("q", term));
    }
    let body: Value = s
        .http
        .get(format!("https://api.giphy.com/v1/gifs/{path}"))
        .query(&params)
        .timeout(Duration::from_secs(5))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    Ok(body["data"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|g| {
                    let img = &g["images"]["fixed_height"];
                    let url = img["url"].as_str()?.split('?').next()?.to_string();
                    let small = g["images"]["fixed_height_small"]["url"].as_str().unwrap_or(&url);
                    Some(json!({ "url": url, "preview": small.split('?').next(), "title": g["title"] }))
                })
                .collect()
        })
        .unwrap_or_default())
}

async fn search(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<Q>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("gifs:{}", user.id), 300, 3600).await?;
    let term: String = q.q.trim().to_lowercase().chars().take(100).collect();
    if let Some(key) = &s.config.giphy_api_key {
        match giphy(&s, key, &term).await {
            Ok(items) => return Ok(Json(json!({ "source": "giphy", "items": items }))),
            // The address holds the API key, so it stays out of the log.
            Err(e) => tracing::warn!("giphy search failed: {}", e.without_url()),
        }
    }
    let items: Vec<Value> = SAMPLES
        .iter()
        .filter(|n| term.is_empty() || n.contains(term.as_str()) || term.contains(*n))
        .map(|n| json!({ "url": format!("/media/gifs/{n}.gif"), "preview": format!("/media/gifs/{n}.gif"), "title": n }))
        .collect();
    Ok(Json(json!({ "source": "samples", "items": items })))
}

#[cfg(test)]
mod tests {
    use super::allowed_gif_url;

    #[test]
    fn gif_urls() {
        assert!(allowed_gif_url("/media/gifs/lol.gif"));
        assert!(allowed_gif_url(
            "https://media2.giphy.com/media/abc/200.gif"
        ));
        assert!(!allowed_gif_url("https://evil.com/x.gif"));
        assert!(!allowed_gif_url("https://media.evil.com/x.gif"));
        assert!(!allowed_gif_url("/media/gifs/../avatars/x.jpg"));
        assert!(!allowed_gif_url("javascript:alert(1)"));
    }
}
