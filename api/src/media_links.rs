//! Expiring addresses for photos, videos and audio.
//!
//! The database holds plain addresses such as `/media/images/abc.jpg`. On the way out, every
//! answer and live event gets signed ones: `/media/images/abc.jpg?e=<expiry>&s=<signature>`.
//! nginx asks `GET /api/media-link` whether an address is still good before it serves the file.
//! So a copied link stops working within a day, and nobody can make their own.
//!
//! Signing happens in one place, `sign_answers`, instead of in every query, so a new route can't
//! forget it. It only touches fields the server fills in itself (`FIELDS`): words people typed
//! are left alone, or anyone could have an old address signed by posting it as a caption.
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::Next,
    response::Response,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::Sha256;

use crate::state::AppState;

/// A link works for at least this long, and at most twice as long. Within one stretch a file
/// keeps the same address, so browsers can keep it cached.
const STRETCH_SECS: i64 = 12 * 3600;
/// Links in a data download are opened later than ones on a page.
const DOWNLOAD_SECS: i64 = 7 * 24 * 3600;
const PREFIX: &str = "/media/";
/// Sample GIFs, and stickers, which are made to be passed around. Their addresses travel inside
/// encrypted messages, where the server can't sign them, and must still work years later.
const PUBLIC: [&str; 2] = ["/media/gifs/", "/media/stickers/"];

/// JSON fields that hold a file's address.
const FIELDS: [&str; 10] = [
    "url",
    "thumb_url",
    "avatar_url",
    "cover_url",
    "media_url",
    "attachment_url",
    "preview_url",
    "evidence_url",
    "requester_avatar",
    "thumb",
];
/// JSON that one person's app sends to another's (call setup), passed on as it is.
const FROM_PEOPLE: &str = "data";

#[derive(Clone, Copy, PartialEq)]
pub enum Lasts {
    Day,
    /// For files people save and open later: the data download.
    Week,
}

pub struct Signer(Hmac<Sha256>);

impl Signer {
    pub fn new(jwt_secret: &str) -> Self {
        // Its own key, so a media signature can never pass as anything else.
        let mut mac = mac(jwt_secret.as_bytes());
        mac.update(b"media links v1");
        Signer(self::mac(&mac.finalize().into_bytes()))
    }

    fn signature(&self, path: &str, expires: i64) -> Hmac<Sha256> {
        let mut m = self.0.clone();
        m.update(path.as_bytes());
        m.update(b"\n");
        m.update(expires.to_string().as_bytes());
        m
    }

    fn link(&self, path: &str, expires: i64) -> String {
        let sig = self.signature(path, expires).finalize().into_bytes();
        format!("{path}?e={expires}&s={}", URL_SAFE_NO_PAD.encode(sig))
    }

    /// The address to show for a stored one. None for addresses elsewhere (GIPHY, Google, a CDN)
    /// and ones that are signed already.
    fn sign(&self, url: &str, now: i64, lasts: Lasts) -> Option<String> {
        if !url.starts_with(PREFIX)
            || PUBLIC.iter().any(|p| url.starts_with(p))
            || url.contains('?')
        {
            return None;
        }
        if lasts == Lasts::Week {
            return Some(self.link(url, now + DOWNLOAD_SECS));
        }
        // Files change address at different moments, so they aren't all fetched again at once.
        let shift = url.bytes().fold(7i64, |h, b| {
            (h * 31 + i64::from(b)).rem_euclid(STRETCH_SECS)
        });
        let expires = ((now + shift).div_euclid(STRETCH_SECS) + 2) * STRETCH_SECS - shift;
        Some(self.link(url, expires))
    }

    /// Whether a requested address (path and query, exactly as sent) was signed and still works.
    fn allows(&self, uri: &str, now: i64) -> bool {
        let Some((path, query)) = uri.split_once('?') else {
            return false;
        };
        let Some((expires, sig)) = query
            .strip_prefix("e=")
            .and_then(|q| q.split_once("&s="))
            .and_then(|(e, s)| Some((e.parse::<i64>().ok()?, URL_SAFE_NO_PAD.decode(s).ok()?)))
        else {
            return false;
        };
        expires > now && self.signature(path, expires).verify_slice(&sig).is_ok()
    }

    /// Signs every file address in an answer or event.
    pub fn sign_json(&self, v: &mut Value, lasts: Lasts) {
        self.walk(v, Utc::now().timestamp(), lasts);
    }

    fn walk(&self, v: &mut Value, now: i64, lasts: Lasts) {
        match v {
            Value::Array(list) => list.iter_mut().for_each(|x| self.walk(x, now, lasts)),
            Value::Object(map) => {
                for (k, x) in map.iter_mut() {
                    match x {
                        Value::String(url) if FIELDS.contains(&k.as_str()) => {
                            if let Some(link) = self.sign(url, now, lasts) {
                                *url = link;
                            }
                        }
                        Value::Array(_) | Value::Object(_) if k != FROM_PEOPLE => {
                            self.walk(x, now, lasts)
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
}

fn mac(key: &[u8]) -> Hmac<Sha256> {
    Hmac::new_from_slice(key).expect("HMAC takes a key of any length")
}

/// The stored address behind one the app sends back, such as a highlight's cover.
pub fn stored(url: &str) -> &str {
    if url.starts_with(PREFIX) {
        url.split('?').next().unwrap_or(url)
    } else {
        url
    }
}

/// Middleware: signs the file addresses in JSON answers.
pub async fn sign_answers(State(s): State<AppState>, req: Request, next: Next) -> Response {
    let lasts = if req.uri().path().contains("/me/export") {
        Lasts::Week
    } else {
        Lasts::Day
    };
    let res = next.run(req).await;
    let json = res
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|t| t.as_bytes().starts_with(b"application/json"));
    if !json || !res.status().is_success() {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    let bytes = match axum::body::to_bytes(body, usize::MAX).await {
        Ok(b) => b,
        Err(e) => {
            tracing::error!("couldn't read an answer to sign it: {e}");
            parts.status = StatusCode::INTERNAL_SERVER_ERROR;
            return Response::from_parts(parts, Body::empty());
        }
    };
    // Most answers have no files in them.
    if !bytes.windows(PREFIX.len()).any(|w| w == PREFIX.as_bytes()) {
        return Response::from_parts(parts, Body::from(bytes));
    }
    let signed = serde_json::from_slice::<Value>(&bytes).map(|mut v| {
        s.links.sign_json(&mut v, lasts);
        v.to_string()
    });
    parts.headers.remove(header::CONTENT_LENGTH);
    Response::from_parts(parts, signed.map_or(Body::from(bytes), Body::from))
}

/// Asked by nginx for every file. Needs no database, so it's quick.
pub async fn check(State(s): State<AppState>, headers: HeaderMap) -> StatusCode {
    let ok = headers
        .get("x-original-uri")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|uri| s.links.allows(uri, Utc::now().timestamp()));
    if ok {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::FORBIDDEN
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const URL: &str = "/media/images/abc.jpg";

    #[test]
    fn a_link_works_until_it_expires() {
        let s = Signer::new("secret");
        for now in (1_800_000_000..1_800_100_000).step_by(997) {
            let link = s.sign(URL, now, Lasts::Day).unwrap();
            assert!(s.allows(&link, now));
            assert!(s.allows(&link, now + STRETCH_SECS - 1));
            assert!(!s.allows(&link, now + 2 * STRETCH_SECS));
        }
    }

    #[test]
    fn the_address_stays_the_same_for_a_while() {
        let s = Signer::new("secret");
        let links: std::collections::HashSet<_> = (0..24)
            .map(|h| s.sign(URL, 1_800_000_000 + h * 3600, Lasts::Day))
            .collect();
        assert!(links.len() <= 3);
    }

    #[test]
    fn changed_links_are_refused() {
        let s = Signer::new("secret");
        let now = 1_800_000_000;
        let link = s.sign(URL, now, Lasts::Day).unwrap();
        assert!(!s.allows(URL, now));
        assert!(!s.allows(&link.replace("abc", "abd"), now));
        assert!(!s.allows(&link.replace("e=1", "e=2"), now));
        assert!(!s.allows(&format!("{link}&x=1"), now));
        assert!(!s.allows(&link.replace("/images/", "/images/../images/"), now));
        assert!(!Signer::new("other").allows(&link, now));
        assert!(!s.allows("/media/a?e=99999999999&s=", now));
    }

    #[test]
    fn only_the_servers_own_fields_are_signed() {
        let s = Signer::new("secret");
        let mut v = json!({
            "caption": URL,
            "avatar_url": "https://lh3.googleusercontent.com/a.jpg",
            "media": [{ "url": URL, "variants": [{ "url": URL }], "thumb_url": null }],
            "gif": { "url": "/media/gifs/lol.gif" },
            "data": { "url": URL },
        });
        s.sign_json(&mut v, Lasts::Day);
        assert_eq!(v["caption"], URL);
        assert_eq!(v["data"]["url"], URL);
        assert_eq!(v["gif"]["url"], "/media/gifs/lol.gif");
        assert_eq!(v["avatar_url"], "https://lh3.googleusercontent.com/a.jpg");
        for link in [&v["media"][0]["url"], &v["media"][0]["variants"][0]["url"]] {
            assert!(s.allows(link.as_str().unwrap(), Utc::now().timestamp()));
        }
        // Signing twice changes nothing.
        let once = v.clone();
        s.sign_json(&mut v, Lasts::Day);
        assert_eq!(v, once);
        assert_eq!(stored(v["media"][0]["url"].as_str().unwrap()), URL);
    }
}
