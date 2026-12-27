//! Push notifications to browsers, and to the iPhone app made with "Add to Home Screen".
//!
//! This is the Web Push standard: the browser gives us an address at its maker's push service
//! (Apple, Google, Mozilla or Microsoft) and a key. What we send is encrypted for that browser
//! (RFC 8291), so the push service can't read it, and signed with this server's key (RFC 8292).
//! There's nothing to set up: the key is made on the first start and kept in the database.
//!
//! `push.rs` decides who hears about what; this file only delivers.

use std::{sync::OnceLock, time::Duration};

use axum::{extract::State, routing::get, Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use futures::StreamExt;
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use reqwest::Url;
use ring::{
    aead, agreement, hmac,
    rand::{SecureRandom, SystemRandom},
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING},
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    ratelimit,
    state::AppState,
};

/// Browsers one person gets pushes on.
const MAX_BROWSERS: i64 = 10;
/// Pushes sent at the same time for one event, such as a message in a big group.
const AT_ONCE: usize = 8;

/// The push services browsers use. The address comes from the browser, so without this list
/// anyone could make the server send requests wherever they like, including its own network.
const SERVICES: [&str; 4] = [
    "push.apple.com",
    "fcm.googleapis.com",
    "push.services.mozilla.com",
    "notify.windows.com",
];

struct Signer {
    key: EncodingKey,
    /// What browsers subscribe with, in base64url.
    public: String,
    http: reqwest::Client,
}

static SIGNER: OnceLock<Signer> = OnceLock::new();

/// Loads this server's key, making it on the very first start.
pub async fn init(db: &sqlx::PgPool) -> anyhow::Result<()> {
    let made = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
        .map_err(|_| anyhow::anyhow!("couldn't make the web push key"))?;
    // Several servers may start at once: the first key saved is the one they all use.
    sqlx::query("INSERT INTO web_push_key (pkcs8) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(made.as_ref())
        .execute(db)
        .await?;
    let pkcs8: Vec<u8> = sqlx::query_scalar("SELECT pkcs8 FROM web_push_key")
        .fetch_one(db)
        .await?;
    let _ = SIGNER.set(signer(&pkcs8)?);
    Ok(())
}

fn signer(pkcs8: &[u8]) -> anyhow::Result<Signer> {
    let pair = EcdsaKeyPair::from_pkcs8(
        &ECDSA_P256_SHA256_FIXED_SIGNING,
        pkcs8,
        &SystemRandom::new(),
    )
    .map_err(|e| anyhow::anyhow!("the web push key in the database is damaged: {e}"))?;
    Ok(Signer {
        key: EncodingKey::from_ec_der(pkcs8),
        public: B64.encode(pair.public_key().as_ref()),
        http: reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()?,
    })
}

pub fn router() -> Router<AppState> {
    Router::new().route("/push/web", get(key).post(subscribe).delete(unsubscribe))
}

async fn key() -> Json<Value> {
    Json(json!({ "key": SIGNER.get().map(|s| &s.public) }))
}

/// What a browser's `PushSubscription.toJSON()` looks like.
#[derive(Deserialize)]
struct Subscription {
    endpoint: String,
    keys: Keys,
}

#[derive(Deserialize)]
struct Keys {
    p256dh: String,
    auth: String,
}

async fn subscribe(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Subscription>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("webpush:{}", user.id), 60, 3600).await?;
    let bad = || AppError::BadRequest("This browser's push address isn't valid".into());
    if b.endpoint.len() > 2000 || !allowed(&b.endpoint) {
        return Err(bad());
    }
    let decode = |v: &str| B64.decode(v.trim_end_matches('='));
    let p256dh = decode(&b.keys.p256dh).map_err(|_| bad())?;
    let auth = decode(&b.keys.auth).map_err(|_| bad())?;
    // Trying the key now means a bad one is refused here instead of failing on every push.
    if auth.len() != 16 || encrypt(&p256dh, &auth, b"{}").is_none() {
        return Err(bad());
    }
    sqlx::query(
        "INSERT INTO web_push (endpoint, user_id, session_id, p256dh, auth) VALUES ($1,$2,$3,$4,$5) \
         ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, \
         p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, last_seen = now()",
    )
    .bind(&b.endpoint)
    .bind(user.id)
    .bind(user.sid)
    .bind(&p256dh)
    .bind(&auth)
    .execute(&s.db)
    .await?;
    sqlx::query(
        "DELETE FROM web_push WHERE endpoint IN (SELECT endpoint FROM web_push WHERE user_id = $1 \
         ORDER BY last_seen DESC OFFSET $2)",
    )
    .bind(user.id)
    .bind(MAX_BROWSERS)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct Forget {
    endpoint: String,
}

async fn unsubscribe(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Forget>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM web_push WHERE endpoint = $1 AND user_id = $2")
        .bind(&b.endpoint)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

fn allowed(endpoint: &str) -> bool {
    let Ok(url) = Url::parse(endpoint) else {
        return false;
    };
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && SERVICES
            .iter()
            .any(|s| host == *s || host.strip_suffix(s).is_some_and(|h| h.ends_with('.')))
}

/// Who to contact about these pushes. Apple refuses anything but a real web or email address.
fn contact(public_url: &str) -> String {
    if public_url.starts_with("https://") {
        public_url.into()
    } else {
        "https://github.com/haoyetlaw/no-ai-social".into()
    }
}

/// Sends a notification to every browser these people turned them on in.
pub async fn send(s: &AppState, users: &[Uuid], title: &str, body: &str, url: &str, tag: &str) {
    let Some(signer) = SIGNER.get() else { return };
    let to: Vec<(String, Vec<u8>, Vec<u8>)> = sqlx::query_as(
        "SELECT w.endpoint, w.p256dh, w.auth FROM web_push w JOIN sessions se ON se.id = w.session_id \
         JOIN users u ON u.id = w.user_id \
         WHERE w.user_id = ANY($1) AND se.revoked_at IS NULL AND u.status = 'active'",
    )
    .bind(users)
    .fetch_all(&s.db)
    .await
    .unwrap_or_default();
    let payload = json!({ "title": title, "body": body, "url": url, "tag": tag }).to_string();
    let (ttl, urgency) = delivery(tag);
    let contact = contact(&s.config.public_url);
    futures::stream::iter(to)
        .for_each_concurrent(AT_ONCE, |(endpoint, p256dh, auth)| {
            let (payload, contact) = (&payload, &contact);
            async move {
                let Some(sealed) = encrypt(&p256dh, &auth, payload.as_bytes()) else {
                    return;
                };
                let Some(authorization) = authorization(signer, &endpoint, contact) else {
                    return;
                };
                let res = signer
                    .http
                    .post(&endpoint)
                    .header("Authorization", authorization)
                    .header("Content-Encoding", "aes128gcm")
                    .header("Content-Type", "application/octet-stream")
                    .header("TTL", ttl)
                    .header("Urgency", urgency)
                    .body(sealed)
                    .send()
                    .await;
                match res {
                    Ok(r) if r.status().is_success() => {
                        metrics::counter!("web_push_sent_total").increment(1);
                    }
                    // The app was deleted, or notifications were turned off: stop sending to it.
                    Ok(r) if [404, 410].contains(&r.status().as_u16()) => {
                        let _ = sqlx::query("DELETE FROM web_push WHERE endpoint = $1")
                            .bind(&endpoint)
                            .execute(&s.db)
                            .await;
                    }
                    Ok(r) => {
                        let status = r.status();
                        let text = r.text().await.unwrap_or_default();
                        tracing::warn!(
                            "web push not sent ({status}): {}",
                            text.chars().take(300).collect::<String>()
                        );
                    }
                    // The address is private to that browser, so it stays out of the log.
                    Err(e) => tracing::warn!("web push not sent: {}", e.without_url()),
                }
            }
        })
        .await;
}

/// How many seconds a push is worth keeping for a phone that's off, and how urgent it is.
fn delivery(tag: &str) -> (u32, &'static str) {
    match tag.split('-').next() {
        // A call nobody can answer any more shouldn't ring.
        Some("call") => (45, "high"),
        Some("chat") => (3 * 86400, "high"),
        _ => (86400, "normal"),
    }
}

/// Proves to the push service that this is the server the browser subscribed to.
fn authorization(signer: &Signer, endpoint: &str, contact: &str) -> Option<String> {
    let claims = json!({
        "aud": Url::parse(endpoint).ok()?.origin().ascii_serialization(),
        "exp": chrono::Utc::now().timestamp() + 12 * 3600,
        "sub": contact,
    });
    let token = encode(&Header::new(Algorithm::ES256), &claims, &signer.key).ok()?;
    Some(format!("vapid t={token}, k={}", signer.public))
}

fn sha256_mac(key: &[u8], parts: &[&[u8]]) -> hmac::Tag {
    let mut c = hmac::Context::with_key(&hmac::Key::new(hmac::HMAC_SHA256, key));
    parts.iter().for_each(|p| c.update(p));
    c.sign()
}

/// Encrypts for one browser. None when its key isn't a real one.
fn encrypt(p256dh: &[u8], auth: &[u8], text: &[u8]) -> Option<Vec<u8>> {
    let rng = SystemRandom::new();
    let ours = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).ok()?;
    let our_public = ours.compute_public_key().ok()?;
    let mut salt = [0; 16];
    rng.fill(&mut salt).ok()?;
    let theirs = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, p256dh);
    agreement::agree_ephemeral(ours, &theirs, |shared| {
        seal(shared, our_public.as_ref(), p256dh, auth, &salt, text)
    })
    .ok()?
}

/// The part of RFC 8291 after both sides have the shared secret.
fn seal(
    shared: &[u8],
    ours: &[u8],
    theirs: &[u8],
    auth: &[u8],
    salt: &[u8; 16],
    text: &[u8],
) -> Option<Vec<u8>> {
    let prk = sha256_mac(auth, &[shared]);
    let ikm = sha256_mac(prk.as_ref(), &[b"WebPush: info\0", theirs, ours, &[1]]);
    let prk = sha256_mac(salt, &[ikm.as_ref()]);
    let key = sha256_mac(prk.as_ref(), &[b"Content-Encoding: aes128gcm\0", &[1]]);
    let nonce = sha256_mac(prk.as_ref(), &[b"Content-Encoding: nonce\0", &[1]]);

    let key = aead::UnboundKey::new(&aead::AES_128_GCM, &key.as_ref()[..16]).ok()?;
    let nonce = aead::Nonce::try_assume_unique_for_key(&nonce.as_ref()[..12]).ok()?;
    let mut sealed = text.to_vec();
    sealed.push(2); // marks the last (here the only) record
    aead::LessSafeKey::new(key)
        .seal_in_place_append_tag(nonce, aead::Aad::empty(), &mut sealed)
        .ok()?;

    let mut out = salt.to_vec();
    out.extend(4096u32.to_be_bytes());
    out.push(ours.len() as u8);
    out.extend(ours);
    out.extend(sealed);
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The worked example in RFC 8291, section 5 and appendix A.
    #[test]
    fn encrypts_like_the_standard() {
        let d = |v| B64.decode(v).unwrap();
        let sealed = seal(
            &d("kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs"),
            &d("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"),
            &d("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
            &d("BTBZMqHH6r4Tts7J_aSIgg"),
            &d("DGv6ra1nlYgDCS1FRnbzlw").try_into().unwrap(),
            b"When I grow up, I want to be a watermelon",
        )
        .unwrap();
        assert_eq!(
            B64.encode(sealed),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml\
             mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT\
             pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }

    #[test]
    fn a_made_up_key_is_refused() {
        assert!(encrypt(&[4; 65], &[0; 16], b"hi").is_none());
        assert!(encrypt(b"short", &[0; 16], b"hi").is_none());
    }

    #[test]
    fn only_real_push_services_are_contacted() {
        for ok in [
            "https://web.push.apple.com/QGuQyavXutnMH",
            "https://fcm.googleapis.com/fcm/send/abc:def",
            "https://updates.push.services.mozilla.com/wpush/v2/abc",
            "https://wns2-par02p.notify.windows.com/w/?token=abc",
        ] {
            assert!(allowed(ok), "{ok}");
        }
        for bad in [
            "http://web.push.apple.com/x",
            "https://web.push.apple.com:8443/x",
            "https://evilpush.apple.com/x",
            "https://push.apple.com.evil.example/x",
            "https://web.push.apple.com@evil.example/x",
            "https://localhost/x",
            "https://169.254.169.254/latest",
            "http://db:5432/",
            "nonsense",
        ] {
            assert!(!allowed(bad), "{bad}");
        }
    }

    #[test]
    fn signs_with_a_key_browsers_can_check() {
        let made =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
                .unwrap();
        let s = signer(made.as_ref()).unwrap();
        let header = authorization(
            &s,
            "https://web.push.apple.com/abc",
            "https://human.example",
        )
        .unwrap();
        let token = header
            .strip_prefix("vapid t=")
            .and_then(|h| h.split_once(", k="))
            .unwrap()
            .0;
        let public = B64.decode(&s.public).unwrap();
        assert_eq!(public.len(), 65);
        let mut rules = jsonwebtoken::Validation::new(Algorithm::ES256);
        rules.set_audience(&["https://web.push.apple.com"]);
        let claims = jsonwebtoken::decode::<Value>(
            token,
            &jsonwebtoken::DecodingKey::from_ec_der(&public),
            &rules,
        )
        .unwrap()
        .claims;
        assert_eq!(claims["sub"], "https://human.example");
    }

    #[test]
    fn a_missed_call_does_not_ring_later() {
        assert!(delivery("call-0190").0 < 60);
        assert_eq!(delivery("chat-0190").1, "high");
        assert_eq!(delivery("activity-like").1, "normal");
    }
}
