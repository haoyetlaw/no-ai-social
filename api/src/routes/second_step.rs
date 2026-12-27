//! The second sign-in step for admins: a code from an authenticator app after the password,
//! phone code or Google (TOTP, RFC 6238: HMAC-SHA1, 6 digits, 30 seconds).
//!
//! It's off until an admin turns it on, so nobody is locked out by an update. Turning it on
//! takes a working code from the app first, and gives ten one-time recovery codes. If those are
//! gone too, whoever runs the server can turn it off with `api second-step-off <username>`.
//!
//! Every way of signing in goes through `routes::auth::respond`, which asks `ticket_for` first.
use axum::{
    extract::State,
    routing::{get, post},
    Json, Router,
};
use chrono::Utc;
use hmac::{Hmac, KeyInit, Mac};
use rand::{rngs::OsRng, RngCore};
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    auth::{AdminUser, AuthUser, ClientInfo},
    error::{AppError, AppResult},
    models::AuthResponse,
    ratelimit,
    routes::{account, admin::audit, auth::start_and_answer},
    state::AppState,
};

const STEP_SECS: i64 = 30;
const TICKET_TTL_SECS: u64 = 300;
const SETUP_TTL_SECS: u64 = 900;
const RECOVERY_CODES: usize = 10;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me/second-step", get(state))
        .route("/me/second-step/start", post(start))
        .route("/me/second-step/confirm", post(confirm))
        .route("/me/second-step/off", post(turn_off))
        .route("/me/second-step/recovery", post(new_recovery))
}

// ------------------------------------------------------------ codes

fn totp(secret: &[u8], step: i64) -> String {
    let mut mac = Hmac::<Sha1>::new_from_slice(secret).expect("HMAC takes a key of any length");
    mac.update(&step.to_be_bytes());
    let h = mac.finalize().into_bytes();
    let at = usize::from(h[19] & 15);
    let n = u32::from_be_bytes([h[at] & 0x7f, h[at + 1], h[at + 2], h[at + 3]]);
    format!("{:06}", n % 1_000_000)
}

/// The step a code belongs to: now, or one either side for clocks that are a little off.
fn matching_step(secret: &[u8], code: &str, now: i64) -> Option<i64> {
    let current = now.div_euclid(STEP_SECS);
    (current - 1..=current + 1).find(|step| totp(secret, *step) == code)
}

const BASE32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

fn base32(bytes: &[u8]) -> String {
    let mut out = String::new();
    let (mut held, mut bits) = (0u32, 0);
    for b in bytes {
        held = (held << 8) | u32::from(*b);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(char::from(BASE32[(held >> bits) as usize & 31]));
        }
    }
    if bits > 0 {
        out.push(char::from(BASE32[(held << (5 - bits)) as usize & 31]));
    }
    out
}

/// Letters and digits only, in capitals: people type codes with spaces and dashes.
fn tidy(code: &str) -> String {
    code.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(64)
        .collect::<String>()
        .to_uppercase()
}

fn random<const N: usize>() -> [u8; N] {
    let mut b = [0; N];
    OsRng.fill_bytes(&mut b);
    b
}

fn hash(recovery: &str) -> String {
    Sha256::digest(recovery.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Checks a code and uses it up. Guesses are limited per account, whichever route they come by.
async fn use_code(s: &AppState, user: Uuid, code: &str) -> AppResult<()> {
    ratelimit::check(s, &format!("2step:{user}"), 10, 3600).await?;
    let code = tidy(code);
    let used = if code.len() == 6 {
        let secret: Option<Vec<u8>> =
            sqlx::query_scalar("SELECT secret FROM second_steps WHERE user_id = $1")
                .bind(user)
                .fetch_optional(&s.db)
                .await?;
        match secret.and_then(|k| matching_step(&k, &code, Utc::now().timestamp())) {
            // The condition makes each code work once, even in two requests at the same time.
            Some(step) => sqlx::query(
                "UPDATE second_steps SET last_step = $2 WHERE user_id = $1 AND last_step < $2",
            )
            .bind(user)
            .bind(step)
            .execute(&s.db)
            .await?
            .rows_affected(),
            None => 0,
        }
    } else {
        sqlx::query("DELETE FROM recovery_codes WHERE user_id = $1 AND code_hash = $2")
            .bind(user)
            .bind(hash(&code))
            .execute(&s.db)
            .await?
            .rows_affected()
    };
    if used == 0 {
        return Err(AppError::BadRequest(
            "That code is wrong or was already used. Wait for the next one and try again".into(),
        ));
    }
    Ok(())
}

async fn is_on(s: &AppState, user: Uuid) -> AppResult<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM second_steps WHERE user_id = $1)")
            .bind(user)
            .fetch_one(&s.db)
            .await?,
    )
}

/// Makes a fresh set of recovery codes in place of the old ones.
async fn make_recovery(tx: &mut sqlx::PgConnection, user: Uuid) -> AppResult<Vec<String>> {
    let codes: Vec<String> = (0..RECOVERY_CODES)
        .map(|_| base32(&random::<10>()))
        .collect();
    let hashes: Vec<String> = codes.iter().map(|c| hash(c)).collect();
    sqlx::query("DELETE FROM recovery_codes WHERE user_id = $1")
        .bind(user)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO recovery_codes (user_id, code_hash) SELECT $1, unnest($2::text[])")
        .bind(user)
        .bind(&hashes)
        .execute(&mut *tx)
        .await?;
    // Shown in fours, like ABCD-EFGH-IJKL-MNOP.
    Ok(codes
        .iter()
        .map(|c| [&c[..4], &c[4..8], &c[8..12], &c[12..]].join("-"))
        .collect())
}

// ------------------------------------------------------------ signing in

#[derive(Serialize, Deserialize)]
struct Pending {
    user: Uuid,
    is_new: bool,
}

/// When the account has a second step: a ticket that says the first one went well. It opens
/// nothing by itself.
pub async fn ticket_for(s: &AppState, user: Uuid, is_new: bool) -> AppResult<Option<String>> {
    if !is_on(s, user).await? {
        return Ok(None);
    }
    let ticket = base32(&random::<32>());
    let pending = serde_json::to_string(&Pending { user, is_new })
        .map_err(|e| AppError::Internal(e.into()))?;
    let mut r = s.redis.clone();
    let _: () = r
        .set_ex(format!("2step:ticket:{ticket}"), pending, TICKET_TTL_SECS)
        .await?;
    Ok(Some(ticket))
}

#[derive(Deserialize)]
pub struct FinishBody {
    ticket: String,
    code: String,
}

/// `POST /auth/second-step`: trades the ticket and a code for a session.
pub async fn finish(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<FinishBody>,
) -> AppResult<Json<AuthResponse>> {
    ratelimit::check(&s, &format!("2step:ip:{}", client.ip), 30, 900).await?;
    let key = format!("2step:ticket:{}", tidy(&b.ticket));
    let mut r = s.redis.clone();
    let raw: Option<String> = r.get(&key).await?;
    let pending: Pending = raw
        .and_then(|v| serde_json::from_str(&v).ok())
        .ok_or_else(|| AppError::Forbidden("That took too long. Log in again".into()))?;
    use_code(&s, pending.user, &b.code).await?;
    let _: () = r.del(&key).await?;
    start_and_answer(&s, pending.user, pending.is_new, &client, None).await
}

// ------------------------------------------------------------ settings

async fn state(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM recovery_codes WHERE user_id = $1")
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    Ok(Json(
        json!({ "on": is_on(&s, user.id).await?, "recovery_left": left }),
    ))
}

#[derive(Deserialize)]
struct StartBody {
    #[serde(default)]
    password: Option<String>,
}

/// Makes a secret for the authenticator app. Nothing changes until a code from it is confirmed.
async fn start(
    State(s): State<AppState>,
    AdminUser(user): AdminUser,
    Json(b): Json<StartBody>,
) -> AppResult<Json<Value>> {
    account::check_password(&s, &user, b.password.as_deref()).await?;
    if is_on(&s, user.id).await? {
        return Err(AppError::Conflict("The second step is already on".into()));
    }
    let secret = base32(&random::<20>());
    let mut r = s.redis.clone();
    let _: () = r
        .set_ex(format!("2step:setup:{}", user.id), &secret, SETUP_TTL_SECS)
        .await?;
    let username: String = sqlx::query_scalar("SELECT username::text FROM users WHERE id = $1")
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    // Usernames are letters, digits, dots and underscores, so they need no escaping.
    Ok(Json(json!({
        "secret": secret,
        "uri": format!("otpauth://totp/Human:{username}?secret={secret}&issuer=Human"),
    })))
}

fn from_base32(text: &str) -> Vec<u8> {
    let (mut out, mut held, mut bits) = (vec![], 0u32, 0);
    for v in text
        .bytes()
        .filter_map(|c| BASE32.iter().position(|b| *b == c))
    {
        held = (held << 5) | v as u32;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    out
}

#[derive(Deserialize)]
struct CodeBody {
    code: String,
}

/// Turns the second step on, once the app shows a right code. Other devices are signed out,
/// because they got in without it.
async fn confirm(
    State(s): State<AppState>,
    AdminUser(user): AdminUser,
    Json(b): Json<CodeBody>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("2step:setup:{}", user.id), 30, 3600).await?;
    let mut r = s.redis.clone();
    let key = format!("2step:setup:{}", user.id);
    let secret: Option<String> = r.get(&key).await?;
    let secret = from_base32(&secret.ok_or_else(|| {
        AppError::BadRequest("That took too long. Start again to get a new QR code".into())
    })?);
    let step = matching_step(&secret, &tidy(&b.code), Utc::now().timestamp()).ok_or_else(|| {
        AppError::BadRequest(
            "That code isn't right. Check that your phone's clock is set automatically".into(),
        )
    })?;
    let mut tx = s.db.begin().await?;
    let added = sqlx::query(
        "INSERT INTO second_steps (user_id, secret, last_step) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(user.id)
    .bind(&secret)
    .bind(step)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if added == 0 {
        return Err(AppError::Conflict("The second step is already on".into()));
    }
    let recovery = make_recovery(&mut tx, user.id).await?;
    tx.commit().await?;
    let _: () = r.del(&key).await?;
    account::revoke_others(&s, &user).await?;
    audit(&s, user.id, "second_step_on", "user", user.id, "").await?;
    Ok(Json(json!({ "recovery_codes": recovery })))
}

/// Turns it off. Takes a code (or a recovery code), so a stolen session can't. Works for people
/// who aren't admins any more, too.
async fn turn_off(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<CodeBody>,
) -> AppResult<Json<Value>> {
    use_code(&s, user.id, &b.code).await?;
    sqlx::query("DELETE FROM second_steps WHERE user_id = $1")
        .bind(user.id)
        .execute(&s.db)
        .await?;
    audit(&s, user.id, "second_step_off", "user", user.id, "").await?;
    Ok(Json(json!({ "on": false })))
}

/// New recovery codes; the old ones stop working.
async fn new_recovery(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<CodeBody>,
) -> AppResult<Json<Value>> {
    use_code(&s, user.id, &b.code).await?;
    let mut tx = s.db.begin().await?;
    let recovery = make_recovery(&mut tx, user.id).await?;
    tx.commit().await?;
    Ok(Json(json!({ "recovery_codes": recovery })))
}

/// `api second-step-off <username>`, for an admin who lost their phone and recovery codes.
pub async fn off_from_server(db: &sqlx::PgPool, username: &str) -> anyhow::Result<()> {
    let n = sqlx::query(
        "DELETE FROM second_steps WHERE user_id = (SELECT id FROM users WHERE username = $1)",
    )
    .bind(username.trim_start_matches('@'))
    .execute(db)
    .await?
    .rows_affected();
    if n == 0 {
        anyhow::bail!("@{username} has no second step, or there is no such account");
    }
    println!("The second step is off for @{username}. They can sign in and set it up again.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // RFC 6238, appendix B, cut to 6 digits.
    const SECRET: &[u8] = b"12345678901234567890";

    #[test]
    fn codes_match_the_standard() {
        for (time, code) in [
            (59, "287082"),
            (1_111_111_109, "081804"),
            (1_234_567_890, "005924"),
            (20_000_000_000, "353130"),
        ] {
            assert_eq!(totp(SECRET, time / STEP_SECS), code);
        }
    }

    #[test]
    fn clocks_may_be_half_a_minute_off() {
        assert_eq!(matching_step(SECRET, "287082", 59), Some(1));
        assert_eq!(matching_step(SECRET, "287082", 59 + 30), Some(1));
        assert_eq!(matching_step(SECRET, "287082", 59 - 30), Some(1));
        assert_eq!(matching_step(SECRET, "287082", 59 + 61), None);
        assert_eq!(matching_step(SECRET, "", 59), None);
    }

    #[test]
    fn base32_round_trips() {
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
        assert_eq!(from_base32("MZXW6YTBOI"), b"foobar");
        let key = random::<20>();
        assert_eq!(from_base32(&base32(&key)), key);
        assert_eq!(base32(&random::<10>()).len(), 16);
    }

    #[test]
    fn codes_can_be_typed_loosely() {
        assert_eq!(tidy(" abcd-efgh ijkl"), "ABCDEFGHIJKL");
        assert_eq!(tidy("123 456"), "123456");
    }
}
