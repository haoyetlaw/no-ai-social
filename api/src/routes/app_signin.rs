//! Signing in to the Android app through the phone's browser.
//!
//! Google refuses its sign-in inside apps that show web pages, so the app opens the browser
//! instead. The hand-off works like OAuth's PKCE:
//!
//! 1. The app makes a random `verifier`, keeps it, and opens `/app-signin?challenge=<hash>`.
//! 2. The person signs in with Google on that page. `POST /auth/app/google` checks them and
//!    returns a one-time code tied to the challenge. The browser itself is not signed in.
//! 3. The page sends the code back to the app through a link only the app opens.
//! 4. The app trades the code and its verifier for a session with `POST /auth/app/finish`.
//!
//! A code seen by anything else on the phone is useless without the verifier, works once, and
//! stops working after two minutes.
use axum::{extract::State, Json};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    auth::ClientInfo,
    error::{AppError, AppResult},
    models::AuthResponse,
    ratelimit,
    routes::auth::{google_account, respond, GoogleBody},
    state::AppState,
};

const CODE_TTL_SECS: u64 = 120;

#[derive(Serialize, Deserialize)]
struct Pending {
    user: Uuid,
    is_new: bool,
    challenge: String,
}

fn hash(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// A challenge is an unpadded base64url SHA-256: exactly 43 characters.
fn valid_challenge(c: &str) -> bool {
    c.len() == 43 && matches!(URL_SAFE_NO_PAD.decode(c), Ok(b) if b.len() == 32)
}

fn matches_challenge(verifier: &str, challenge: &str) -> bool {
    (43..=128).contains(&verifier.len()) && hash(verifier) == challenge
}

#[derive(Deserialize)]
pub struct StartBody {
    challenge: String,
    #[serde(flatten)]
    google: GoogleBody,
}

/// The browser's half: checks the Google account and returns a one-time code for the app.
pub async fn start(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<StartBody>,
) -> AppResult<Json<Value>> {
    if !valid_challenge(&b.challenge) {
        return Err(AppError::BadRequest(
            "This sign-in link isn't valid. Start again from the app".into(),
        ));
    }
    let (user, is_new) = google_account(&s, &client, &b.google).await?;
    let code = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let pending = serde_json::to_string(&Pending {
        user,
        is_new,
        challenge: b.challenge,
    })
    .map_err(|e| AppError::Internal(e.into()))?;
    let mut r = s.redis.clone();
    let _: () = r
        .set_ex(format!("appsignin:{code}"), pending, CODE_TTL_SECS)
        .await?;
    Ok(Json(json!({ "code": code })))
}

#[derive(Deserialize)]
pub struct FinishBody {
    code: String,
    verifier: String,
}

/// The app's half: trades the code and the verifier it kept for a session.
pub async fn finish(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<FinishBody>,
) -> AppResult<Json<AuthResponse>> {
    ratelimit::check(&s, &format!("appsignin:{}", client.ip), 30, 900).await?;
    let fail = || AppError::BadRequest("That sign-in has expired. Try again".into());
    if b.code.len() != 64 || !b.code.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(fail());
    }
    let mut r = s.redis.clone();
    // Read and delete in one step, so a code can never be used twice.
    let raw: Option<String> = r.get_del(format!("appsignin:{}", b.code)).await?;
    let pending: Pending = raw
        .and_then(|v| serde_json::from_str(&v).ok())
        .ok_or_else(fail)?;
    if !matches_challenge(&b.verifier, &pending.challenge) {
        return Err(fail());
    }
    respond(&s, pending.user, pending.is_new, &client).await
}

#[cfg(test)]
mod tests {
    use super::*;

    // The example from RFC 7636, appendix B. The app's own test uses the same pair.
    const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    #[test]
    fn verifier_opens_only_its_own_challenge() {
        assert!(matches_challenge(VERIFIER, CHALLENGE));
        assert!(!matches_challenge(&VERIFIER.replace('d', "e"), CHALLENGE));
        assert!(!matches_challenge(CHALLENGE, CHALLENGE));
        assert!(!matches_challenge("", &hash("")));
    }

    #[test]
    fn challenge_must_be_a_sha256() {
        assert!(valid_challenge(CHALLENGE));
        assert!(!valid_challenge(""));
        assert!(!valid_challenge(&CHALLENGE[1..]));
        assert!(!valid_challenge(&"!".repeat(43)));
    }
}
