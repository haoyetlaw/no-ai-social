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
use futures::future::join_all;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use redis::AsyncCommands;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    lang::{self, put, Lang},
    ratelimit,
    routes::notifications::Alert,
    state::AppState,
    web_push,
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
    /// The app shows incoming calls itself (see `ring`).
    #[serde(default)]
    rings: bool,
    /// The app shows new messages itself, with a way to answer them (see `message`).
    #[serde(default)]
    replies: bool,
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
        "INSERT INTO push_devices (token, user_id, session_id, platform, rings, replies) VALUES ($1,$2,$3,$4,$5,$6) \
         ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, \
         platform = EXCLUDED.platform, rings = EXCLUDED.rings, replies = EXCLUDED.replies, last_seen = now()",
    )
    .bind(token)
    .bind(user.id)
    .bind(user.sid)
    .bind(&b.platform)
    .bind(b.rings)
    .bind(b.replies)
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
pub fn activity_text(l: Lang, kind: &str) -> &'static str {
    match kind {
        "like" => l.tr("@{name} liked your post"),
        "comment" => l.tr("@{name} commented on your post"),
        "reply" => l.tr("@{name} replied to your comment"),
        "comment_like" => l.tr("@{name} liked your comment"),
        "follow" => l.tr("@{name} started following you"),
        "follow_request" => l.tr("@{name} asked to follow you"),
        "follow_accept" => l.tr("@{name} accepted your follow request"),
        "mention" => l.tr("@{name} mentioned you"),
        "tag" => l.tr("@{name} tagged you in a post"),
        "repost" => l.tr("@{name} reposted your post"),
        "met" => l.tr("@{name} says you met in person"),
        "vouch" => l.tr("@{name} vouched that you're a real person"),
        "credit" => l.tr("@{name} credited you on a post"),
        "credit_accept" => l.tr("@{name} accepted your credit"),
        "quote" => l.tr("@{name} quoted your post"),
        "post" => l.tr("@{name} shared a new post"),
        "ai_disputed" => {
            l.tr("Members think a post of yours may be AI-made. You can explain how you made it")
        }
        "ai_cleared" => l.tr("A moderator checked your post and found no sign of AI"),
        _ => l.tr("@{name} has something new for you"),
    }
}

/// Pushes an activity notification that was just saved. Runs in the background.
pub fn activity(s: &AppState, user: Uuid, name: String, kind: &str, alert: Alert) {
    let s = s.clone();
    let kind = kind.to_string();
    tokio::spawn(async move {
        let l = lang::of(&s, user).await;
        let who = with_others(l, name, alert.others);
        let body = put(activity_text(l, &kind), &[("name", &who)]);
        send_to_users(&s, &[user], "Human", &body, &alert.url, &alert.tag).await;
    });
}

/// "ana", or "ana and 3 others".
fn with_others(l: Lang, name: String, others: i64) -> String {
    if others == 0 {
        return name;
    }
    l.fill(
        if others == 1 {
            "{names} and {n} other"
        } else {
            "{names} and {n} others"
        },
        &[("names", &name), ("n", &others.to_string())],
    )
}

/// Pushes news about a support ticket. It says nothing about what the ticket is about.
pub fn support(s: &AppState, user: Uuid, ticket: Uuid, kind: &str) {
    let s = s.clone();
    let reply = kind == "support_reply";
    tokio::spawn(async move {
        let l = lang::of(&s, user).await;
        let body = if reply {
            l.tr("Human support replied to your ticket")
        } else {
            l.tr("Human support updated your ticket")
        };
        let url = format!("/support/{ticket}");
        let tag = format!("activity-support-{ticket}");
        send_to_users(&s, &[user], "Human", body, &url, &tag).await;
    });
}

/// A group's name. Groups without one have an empty title.
fn named(title: Option<String>, otherwise: &str) -> String {
    title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| otherwise.into())
}

/// Pushes "new message" to everyone in a chat except the sender, anyone who muted it and anyone who
/// paused notifications or has quiet hours now.
pub fn message(s: &AppState, conversation: Uuid, sender: Uuid) {
    let s = s.clone();
    tokio::spawn(async move {
        let to: Vec<Uuid> = sqlx::query_scalar(
            "SELECT cm.user_id FROM conversation_members cm JOIN users u ON u.id = cm.user_id \
             WHERE cm.conversation_id = $1 AND cm.user_id <> $2 AND NOT is_muted(cm) AND NOT is_quiet(u)",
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
        let groups = lang::groups(&s, &to).await;
        let (s, name, title) = (&s, &name, &title);
        join_all(groups.into_iter().map(|(l, to)| async move {
            let (title, body) = if group {
                (
                    named(title.clone(), l.tr("Group chat")),
                    l.fill("@{name} sent a message", &[("name", name)]),
                )
            } else {
                (format!("@{name}"), l.tr("Sent you a message").into())
            };
            push_message(s, &to, conversation, &title, &body).await;
        }))
        .await;
    });
}

async fn push_message(s: &AppState, to: &[Uuid], conversation: Uuid, title: &str, body: &str) {
    let url = format!("/messages/{conversation}");
    let tag = format!("chat-{conversation}");
    let data = json!({
        "type": "message",
        "conversation": conversation,
        "title": title,
        "body": body,
    });
    // Android shows ordinary notifications itself, and those can't be answered. Apps that know
    // how get the message as data and show it with Reply.
    tokio::join!(
        async {
            let tokens = devices(s, to, Shows::Replies(true)).await;
            send(s, tokens, |t| {
                data_message(t, data.clone(), MESSAGE_TTL_SECS)
            })
            .await;
        },
        async {
            let tokens = devices(s, to, Shows::Replies(false)).await;
            send(s, tokens, |t| notification(t, title, body, &url, &tag)).await;
        },
        web_push::send(s, to, title, body, &url, &tag),
    );
}

/// Rings a phone whose app is closed: "@name is calling you", with Answer and Decline.
pub fn call(s: &AppState, call: Uuid, conversation: Uuid, caller: Uuid, callee: Uuid, video: bool) {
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
        let l = lang::of(&s, callee).await;
        let title = l.fill("@{name} is calling you", &[("name", &name)]);
        let decline = decline_ticket(&s, call, callee).await.unwrap_or_default();
        ring(
            &s,
            &[callee],
            Ring {
                call,
                conversation,
                name: &format!("@{name}"),
                video,
                group: false,
                decline: &decline,
            },
            &title,
            if video {
                l.tr("Video call")
            } else {
                l.tr("Voice call")
            },
        )
        .await;
    });
}

/// Rings phones for a group call: the group's name, and who started it.
pub fn group_call(
    s: &AppState,
    call: Uuid,
    conversation: Uuid,
    caller: Uuid,
    to: Vec<Uuid>,
    video: bool,
) {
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
        let groups = lang::groups(&s, &to).await;
        let (s, name, title) = (&s, &name, &title);
        join_all(groups.into_iter().map(|(l, to)| async move {
            let title = named(title.clone(), l.tr("Group call"));
            ring(
                s,
                &to,
                Ring {
                    call,
                    conversation,
                    name: &title,
                    video,
                    group: true,
                    decline: "",
                },
                &title,
                &l.fill(
                    if video {
                        "@{name} started a video call"
                    } else {
                        "@{name} started a voice call"
                    },
                    &[("name", name)],
                ),
            )
            .await;
        }))
        .await;
    });
}

/// Stops phones ringing for a call that was answered elsewhere, declined or given up.
pub fn stop_ringing(s: &AppState, call: Uuid, callee: Uuid) {
    if fcm().is_none() {
        return;
    }
    let s = s.clone();
    tokio::spawn(async move {
        let tokens = devices(&s, &[callee], Shows::Rings(true)).await;
        send(&s, tokens, |t| {
            data_message(
                t,
                json!({ "type": "call_over", "call": call }),
                RING_TTL_SECS,
            )
        })
        .await;
    });
}

struct Ring<'a> {
    call: Uuid,
    conversation: Uuid,
    name: &'a str,
    video: bool,
    group: bool,
    decline: &'a str,
}

/// Apps that ring by themselves get the call as data. The others, browsers and iPhones show a
/// notification.
async fn ring(s: &AppState, to: &[Uuid], r: Ring<'_>, title: &str, body: &str) {
    let data = json!({
        "type": "call",
        "call": r.call,
        "conversation": r.conversation,
        "name": r.name,
        "video": r.video.to_string(),
        "group": r.group.to_string(),
        "decline": r.decline,
    });
    let ringing = devices(s, to, Shows::Rings(true)).await;
    send(s, ringing, |t| data_message(t, data.clone(), RING_TTL_SECS)).await;
    let others = devices(s, to, Shows::Rings(false)).await;
    let url = format!("/messages/{}", r.conversation);
    let tag = format!("call-{}", r.conversation);
    tokio::join!(
        send(s, others, |t| notification(t, title, body, &url, &tag)),
        web_push::send(s, to, title, body, &url, &tag),
    );
}

/// How long a ring is worth delivering, and its decline ticket worth keeping.
const RING_TTL_SECS: u64 = 60;
/// Google keeps a message for a phone that's off this long: its own default for notifications.
const MESSAGE_TTL_SECS: u64 = 28 * 24 * 3600;

/// Lets the phone decline this one call without opening the app, which holds the sign-in.
async fn decline_ticket(s: &AppState, call: Uuid, callee: Uuid) -> Option<String> {
    let ticket = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let mut r = s.redis.clone();
    let kept: redis::RedisResult<()> = r
        .set_ex(
            format!("declinecall:{ticket}"),
            format!("{call}:{callee}"),
            RING_TTL_SECS,
        )
        .await;
    kept.ok().map(|_| ticket)
}

/// The call and person a decline ticket is for. Works once.
pub async fn take_decline_ticket(s: &AppState, ticket: &str) -> Option<(Uuid, Uuid)> {
    if ticket.len() != 64 || !ticket.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut r = s.redis.clone();
    let kept: Option<String> = r.get_del(format!("declinecall:{ticket}")).await.ok()?;
    let kept = kept?;
    let (call, callee) = kept.split_once(':')?;
    Some((call.parse().ok()?, callee.parse().ok()?))
}

fn data_message(token: &str, data: Value, ttl_secs: u64) -> Value {
    json!({
        "message": {
            "token": token,
            "data": data,
            "android": { "priority": "HIGH", "ttl": format!("{ttl_secs}s") }
        }
    })
}

fn notification(token: &str, title: &str, body: &str, url: &str, tag: &str) -> Value {
    json!({
        "message": {
            "token": token,
            "notification": { "title": title, "body": body },
            "data": { "url": url },
            "android": {
                "priority": "HIGH",
                "notification": { "tag": tag, "channel_id": channel(tag), "color": "#4b7a6d" }
            }
        }
    })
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
    tokio::join!(web_push::send(s, users, title, body, url, tag), async {
        let tokens = devices(s, users, Shows::Anything).await;
        send(s, tokens, |t| notification(t, title, body, url, tag)).await;
    },);
}

/// Which phones to send to, by what their app shows by itself (or doesn't).
enum Shows {
    Anything,
    Rings(bool),
    Replies(bool),
}

/// The phones of these people.
async fn devices(s: &AppState, users: &[Uuid], shows: Shows) -> Vec<String> {
    let (rings, replies) = match shows {
        Shows::Anything => (None, None),
        Shows::Rings(yes) => (Some(yes), None),
        Shows::Replies(yes) => (None, Some(yes)),
    };
    sqlx::query_scalar(
        "SELECT d.token FROM push_devices d JOIN sessions se ON se.id = d.session_id \
         JOIN users u ON u.id = d.user_id \
         WHERE d.user_id = ANY($1) AND se.revoked_at IS NULL AND u.status = 'active' \
         AND ($2::bool IS NULL OR d.rings = $2) AND ($3::bool IS NULL OR d.replies = $3)",
    )
    .bind(users)
    .bind(rings)
    .bind(replies)
    .fetch_all(&s.db)
    .await
    .unwrap_or_default()
}

async fn send(s: &AppState, tokens: Vec<String>, message: impl Fn(&str) -> Value) {
    let Some(fcm) = fcm() else { return };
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
        let msg = message(&token);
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
    fn rings_are_data_only_so_the_app_shows_them() {
        let m = data_message(
            "t",
            json!({ "type": "call", "video": "true" }),
            RING_TTL_SECS,
        );
        assert!(m["message"].get("notification").is_none());
        assert_eq!(m["message"]["android"]["priority"], "HIGH");
        // Firebase refuses data values that aren't strings.
        assert!(m["message"]["data"]
            .as_object()
            .unwrap()
            .values()
            .all(Value::is_string));
    }

    #[test]
    fn one_alert_can_stand_for_many_people() {
        let says = |n| {
            put(
                activity_text(Lang::EN, "like"),
                &[("name", &with_others(Lang::EN, "ana".into(), n))],
            )
        };
        assert_eq!(says(0), "@ana liked your post");
        assert_eq!(says(1), "@ana and 1 other liked your post");
        assert_eq!(says(9), "@ana and 9 others liked your post");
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
            "post",
            "quote",
            "credit_accept",
        ] {
            assert_ne!(
                activity_text(Lang::EN, kind),
                activity_text(Lang::EN, "something-new"),
                "{kind}"
            );
        }
    }
}
