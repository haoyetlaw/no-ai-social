//! Push notifications to the Android app through Firebase Cloud Messaging (FCM).
//!
//! Optional: without a Firebase service account (the `FCM_SERVICE_ACCOUNT` JSON, or a file at
//! `FCM_SERVICE_ACCOUNT_FILE`, by default `secrets/firebase-service-account.json` in the project
//! folder), nothing is sent to Android and everything else works as before. Browsers and iPhones are
//! reached by `web_push.rs`, without Firebase. Pushes never fail the request that caused them.
//! Message pushes never include what was written, only who wrote.

use std::{
    sync::OnceLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{Path, State},
    routing::{delete, get, post},
    Json, Router,
};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    ratelimit,
    routes::notifications::Target,
    state::AppState,
};

const SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
/// Devices one person gets pushes on.
const MAX_DEVICES: i64 = 10;
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
/// Where docker-compose mounts the `secrets/` folder.
const DEFAULT_FILE: &str = "/run/secrets/firebase-service-account.json";

struct Fcm {
    project_id: String,
    client_email: String,
    key: EncodingKey,
    /// Google access token and when it stops working.
    access: Mutex<Option<(String, u64)>>,
}

static FCM: OnceLock<Option<Fcm>> = OnceLock::new();

#[derive(Deserialize)]
struct ServiceAccount {
    project_id: String,
    client_email: String,
    private_key: String,
}

/// Reads the Firebase service account once at startup. Logs why push is off, if it is.
pub fn init() {
    FCM.get_or_init(|| {
        let raw = match std::env::var("FCM_SERVICE_ACCOUNT")
            .ok()
            .filter(|s| !s.trim().is_empty())
        {
            Some(json) => json,
            None => {
                let path = std::env::var("FCM_SERVICE_ACCOUNT_FILE")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| DEFAULT_FILE.into());
                match std::fs::read_to_string(&path) {
                    Ok(s) => s,
                    Err(_) => {
                        tracing::info!(
                            "Android push notifications off: no Firebase service account at {path}"
                        );
                        return None;
                    }
                }
            }
        };
        let account: ServiceAccount = match serde_json::from_str(&raw) {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!("push notifications off: service account JSON is invalid: {e}");
                return None;
            }
        };
        let key = match EncodingKey::from_rsa_pem(account.private_key.as_bytes()) {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!("push notifications off: service account key is invalid: {e}");
                return None;
            }
        };
        tracing::info!(
            "push notifications on for Firebase project {}",
            account.project_id
        );
        Some(Fcm {
            project_id: account.project_id,
            client_email: account.client_email,
            key,
            access: Mutex::new(None),
        })
    });
}

fn fcm() -> Option<&'static Fcm> {
    FCM.get().and_then(|f| f.as_ref())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/push/status", get(status))
        .route("/push/devices", post(register))
        .route("/push/devices/{token}", delete(unregister))
}

async fn status() -> Json<Value> {
    Json(json!({ "enabled": fcm().is_some() }))
}

#[derive(Deserialize)]
struct Register {
    token: String,
    #[serde(default = "android")]
    platform: String,
}

fn android() -> String {
    "android".into()
}

/// Remembers this phone for the signed-in session. Calling it again just refreshes it.
async fn register(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Register>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("pushdev:{}", user.id), 60, 3600).await?;
    let token = b.token.trim();
    if token.is_empty() || token.len() > 4096 {
        return Err(AppError::BadRequest("That device token isn't valid".into()));
    }
    if !["android", "ios", "web"].contains(&b.platform.as_str()) {
        return Err(AppError::BadRequest("Unknown platform".into()));
    }
    sqlx::query(
        "INSERT INTO push_devices (token, user_id, session_id, platform) VALUES ($1,$2,$3,$4) \
         ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, \
         platform = EXCLUDED.platform, last_seen = now()",
    )
    .bind(token)
    .bind(user.id)
    .bind(user.sid)
    .bind(&b.platform)
    .execute(&s.db)
    .await?;
    // Old phones make room, so every push goes to a handful of devices at most.
    sqlx::query(
        "DELETE FROM push_devices WHERE token IN (SELECT token FROM push_devices WHERE user_id = $1 \
         ORDER BY last_seen DESC OFFSET $2)",
    )
    .bind(user.id)
    .bind(MAX_DEVICES)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "ok": true, "enabled": fcm().is_some() })))
}

/// Forgets this phone, such as when signing out.
async fn unregister(
    State(s): State<AppState>,
    user: AuthUser,
    Path(token): Path<String>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM push_devices WHERE token = $1 AND user_id = $2")
        .bind(token)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

/// The Android notification channel for a push, so people can set the sound and importance of
/// messages, calls and activity separately in Android's settings. The app creates these
/// channels (web/src/lib/native.js); older apps without them fall back to the default one.
fn channel(tag: &str) -> &'static str {
    match tag.split('-').next() {
        Some("chat") => "messages",
        Some("call") => "calls",
        _ => "activity",
    }
}

/// The line shown under "Human" for an activity notification.
pub fn activity_text(kind: &str) -> &'static str {
    match kind {
        "like" => "liked your post",
        "comment" => "commented on your post",
        "reply" => "replied to your comment",
        "comment_like" => "liked your comment",
        "follow" => "started following you",
        "follow_request" => "asked to follow you",
        "follow_accept" => "accepted your follow request",
        "mention" => "mentioned you",
        "tag" => "tagged you in a post",
        "repost" => "reposted your post",
        "met" => "says you met in person",
        "vouch" => "vouched that you're a real person",
        "credit" => "credited you on a post",
        _ => "has something new for you",
    }
}

/// Pushes an activity notification that was just saved. Runs in the background.
pub fn activity(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) {
    let s = s.clone();
    let kind = kind.to_string();
    tokio::spawn(async move {
        let Ok(Some(name)) =
            sqlx::query_scalar::<_, String>("SELECT username::text FROM users WHERE id = $1")
                .bind(actor)
                .fetch_optional(&s.db)
                .await
        else {
            return;
        };
        let url = match t.post {
            Some(p) => format!("/p/{p}"),
            None if kind.starts_with("follow") || kind == "met" || kind == "vouch" => {
                format!("/{name}")
            }
            None => "/activity".into(),
        };
        let body = format!("@{name} {}", activity_text(&kind));
        send_to_users(
            &s,
            &[user],
            "Human",
            &body,
            &url,
            &format!("activity-{kind}"),
        )
        .await;
    });
}

/// Pushes "new message" to everyone in a chat except the sender and anyone who muted it.
pub fn message(s: &AppState, conversation: Uuid, sender: Uuid) {
    let s = s.clone();
    tokio::spawn(async move {
        let to: Vec<Uuid> = sqlx::query_scalar(
            "SELECT user_id FROM conversation_members \
             WHERE conversation_id = $1 AND user_id <> $2 AND NOT muted",
        )
        .bind(conversation)
        .bind(sender)
        .fetch_all(&s.db)
        .await
        .unwrap_or_default();
        if to.is_empty() {
            return;
        }
        let row: Option<(String, Option<String>, bool)> = sqlx::query_as(
            "SELECT u.username::text, c.title, c.is_group FROM users u, conversations c \
             WHERE u.id = $1 AND c.id = $2",
        )
        .bind(sender)
        .bind(conversation)
        .fetch_optional(&s.db)
        .await
        .ok()
        .flatten();
        let Some((name, title, group)) = row else {
            return;
        };
        let (title, body) = if group {
            (
                title.unwrap_or_else(|| "Group chat".into()),
                format!("@{name} sent a message"),
            )
        } else {
            (format!("@{name}"), "Sent you a message".into())
        };
        let url = format!("/messages/{conversation}");
        send_to_users(
            &s,
            &to,
            &title,
            &body,
            &url,
            &format!("chat-{conversation}"),
        )
        .await;
    });
}

/// Rings a phone whose app is closed: "@name is calling you". Opens the chat when tapped.
pub fn call(s: &AppState, conversation: Uuid, caller: Uuid, callee: Uuid, video: bool) {
    let s = s.clone();
    tokio::spawn(async move {
        let Ok(Some(name)) =
            sqlx::query_scalar::<_, String>("SELECT username::text FROM users WHERE id = $1")
                .bind(caller)
                .fetch_optional(&s.db)
                .await
        else {
            return;
        };
        let body = if video { "Video call" } else { "Voice call" };
        let url = format!("/messages/{conversation}");
        send_to_users(
            &s,
            &[callee],
            &format!("@{name} is calling you"),
            body,
            &url,
            &format!("call-{conversation}"),
        )
        .await;
    });
}

/// Rings phones for a group call: the group's name, and who started it.
pub fn group_call(s: &AppState, conversation: Uuid, caller: Uuid, to: Vec<Uuid>, video: bool) {
    let s = s.clone();
    tokio::spawn(async move {
        let Ok(Some((name, title))) = sqlx::query_as::<_, (String, Option<String>)>(
            "SELECT u.username::text, c.title FROM users u, conversations c WHERE u.id = $1 AND c.id = $2",
        )
        .bind(caller)
        .bind(conversation)
        .fetch_optional(&s.db)
        .await
        else {
            return;
        };
        let what = if video { "video" } else { "voice" };
        send_to_users(
            &s,
            &to,
            &title.unwrap_or_else(|| "Group call".into()),
            &format!("@{name} started a {what} call"),
            &format!("/messages/{conversation}"),
            &format!("call-{conversation}"),
        )
        .await;
    });
}

/// Reaches people everywhere they turned notifications on: browsers, iPhones and Android phones.
async fn send_to_users(
    s: &AppState,
    users: &[Uuid],
    title: &str,
    body: &str,
    url: &str,
    tag: &str,
) {
    tokio::join!(
        crate::web_push::send(s, users, title, body, url, tag),
        send_to_android(s, users, title, body, url, tag),
    );
}

async fn send_to_android(
    s: &AppState,
    users: &[Uuid],
    title: &str,
    body: &str,
    url: &str,
    tag: &str,
) {
    let Some(fcm) = fcm() else { return };
    let tokens: Vec<String> = sqlx::query_scalar(
        "SELECT d.token FROM push_devices d JOIN sessions se ON se.id = d.session_id \
         JOIN users u ON u.id = d.user_id \
         WHERE d.user_id = ANY($1) AND se.revoked_at IS NULL AND u.status = 'active'",
    )
    .bind(users)
    .fetch_all(&s.db)
    .await
    .unwrap_or_default();
    if tokens.is_empty() {
        return;
    }
    let Some(access) = access_token(s, fcm).await else {
        return;
    };
    let endpoint = format!(
        "https://fcm.googleapis.com/v1/projects/{}/messages:send",
        fcm.project_id
    );
    for token in tokens {
        let msg = json!({
            "message": {
                "token": token,
                "notification": { "title": title, "body": body },
                "data": { "url": url },
                "android": {
                    "priority": "HIGH",
                    "notification": { "tag": tag, "channel_id": channel(tag), "color": "#4b7a6d" }
                }
            }
        });
        let res = s
            .http
            .post(&endpoint)
            .bearer_auth(&access)
            .timeout(Duration::from_secs(10))
            .json(&msg)
            .send()
            .await;
        match res {
            Ok(r) if r.status().is_success() => {
                metrics::counter!("push_sent_total").increment(1);
            }
            Ok(r) => {
                let status = r.status();
                let text = r.text().await.unwrap_or_default();
                // The app was uninstalled or the token was replaced: stop sending to it.
                if status.as_u16() == 404 || text.contains("UNREGISTERED") {
                    let _ = sqlx::query("DELETE FROM push_devices WHERE token = $1")
                        .bind(&token)
                        .execute(&s.db)
                        .await;
                } else {
                    tracing::warn!(
                        "push not sent ({status}): {}",
                        text.chars().take(300).collect::<String>()
                    );
                }
            }
            Err(e) => tracing::warn!("push not sent: {e}"),
        }
    }
}

/// A Google access token for FCM, reused until a minute before it expires.
async fn access_token(s: &AppState, fcm: &Fcm) -> Option<String> {
    let mut cached = fcm.access.lock().await;
    if let Some((token, until)) = cached.as_ref() {
        if now() + 60 < *until {
            return Some(token.clone());
        }
    }
    let iat = now();
    let claims = json!({
        "iss": fcm.client_email,
        "scope": SCOPE,
        "aud": TOKEN_URL,
        "iat": iat,
        "exp": iat + 3600,
    });
    let assertion = match encode(&Header::new(Algorithm::RS256), &claims, &fcm.key) {
        Ok(a) => a,
        Err(e) => {
            tracing::warn!("push: couldn't sign the Google token request: {e}");
            return None;
        }
    };
    let res = s
        .http
        .post(TOKEN_URL)
        .timeout(Duration::from_secs(10))
        .form(&[
            ("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"),
            ("assertion", assertion.as_str()),
        ])
        .send()
        .await;
    let body: Value = match res {
        Ok(r) if r.status().is_success() => r.json().await.ok()?,
        Ok(r) => {
            tracing::warn!("push: Google refused the service account ({})", r.status());
            return None;
        }
        Err(e) => {
            tracing::warn!("push: can't reach Google: {e}");
            return None;
        }
    };
    let token = body.get("access_token")?.as_str()?.to_string();
    let ttl = body
        .get("expires_in")
        .and_then(|v| v.as_u64())
        .unwrap_or(3600);
    *cached = Some((token.clone(), iat + ttl));
    Some(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pushes_go_to_their_own_channel() {
        assert_eq!(channel("chat-0190"), "messages");
        assert_eq!(channel("call-0190"), "calls");
        assert_eq!(channel("activity-like"), "activity");
        assert_eq!(channel("activity-follow_request"), "activity");
    }

    #[test]
    fn every_known_kind_has_its_own_text() {
        for kind in [
            "like",
            "comment",
            "reply",
            "follow",
            "follow_request",
            "mention",
            "met",
        ] {
            assert_ne!(
                activity_text(kind),
                activity_text("something-new"),
                "{kind}"
            );
        }
    }
}
