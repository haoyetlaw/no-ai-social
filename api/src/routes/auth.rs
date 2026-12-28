use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use rand::Rng;
use redis::AsyncCommands;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{
        hash_password, start_session, verify_nothing, verify_password, AuthUser, BearerToken,
        ClientInfo,
    },
    error::{AppError, AppResult},
    google::GoogleClaims,
    hub::{self, Ended},
    lang,
    mailer::{self, Purpose},
    models::{AuthResponse, Me, ME_COLUMNS},
    ratelimit,
    routes::{birthday, decisions, second_step},
    sign_in_alerts,
    state::AppState,
    validate,
};

const OTP_TTL_SECS: u64 = 600;
const OTP_MAX_ATTEMPTS: i64 = 5;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/config", get(config))
        .route("/register", post(register))
        .route("/login", post(login))
        .route("/phone/start", post(phone_start))
        .route("/phone/verify", post(phone_verify))
        .route("/google", post(google))
        .route("/second-step", post(crate::routes::second_step::finish))
        .route("/web-session", post(web_session))
        .route("/app/google", post(crate::routes::app_signin::start))
        .route("/app/finish", post(crate::routes::app_signin::finish))
        .route("/logout", post(logout))
        .route("/logout-all", post(logout_all))
        .route("/email/verify/send", post(send_verification))
        .route("/email/verify", post(confirm_email))
        .route("/password/forgot", post(forgot_password))
        .route("/password/reset", post(reset_password))
}

/// For browsers and apps that signed in before the web app used a cookie: hands the token they
/// kept back in a `token` field, which `web_session::use_cookie` turns into the cookie.
async fn web_session(_user: AuthUser, BearerToken(token): BearerToken) -> Json<Value> {
    Json(json!({ "token": token }))
}

async fn logout(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    sqlx::query("UPDATE sessions SET revoked_at = now() WHERE id = $1")
        .bind(user.sid)
        .execute(&s.db)
        .await?;
    hub::close(&s, user.id, Ended::Only(user.sid)).await;
    Ok(Json(json!({ "ok": true })))
}

async fn logout_all(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    sqlx::query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL")
        .bind(user.id)
        .execute(&s.db)
        .await?;
    sign_in_alerts::forget(&s, user.id).await?;
    hub::close(&s, user.id, Ended::All).await;
    Ok(Json(json!({ "ok": true })))
}

async fn config(State(s): State<AppState>) -> Json<Value> {
    Json(json!({
        "google_client_id": s.config.google_client_id,
        "google_enabled": s.config.google_client_id.is_some() || s.config.dev_mode,
        "google_dev_mode": s.config.google_client_id.is_none() && s.config.dev_mode,
        "phone_enabled": s.config.dev_mode,
        "phone_dev_mode": s.config.dev_mode,
        // Without an email provider, emails are recorded but not sent; in dev mode the app
        // shows their links instead.
        "email_enabled": s.config.smtp.is_some(),
        "email_dev_mode": s.config.smtp.is_none() && s.config.dev_mode,
        "password_reset_enabled": s.config.smtp.is_some() || s.config.dev_mode,
    }))
}

pub async fn load_me(s: &AppState, id: Uuid) -> AppResult<Me> {
    let mut me = sqlx::query_as::<_, Me>(sqlx::AssertSqlSafe(format!(
        "SELECT {ME_COLUMNS} FROM users WHERE id = $1"
    )))
    .bind(id)
    .fetch_one(&s.db)
    .await?;
    // Test accounts made by scripts have none, and aren't asked.
    me.needs_birthday &= !s.config.dev_mode;
    Ok(me)
}

pub async fn respond(
    s: &AppState,
    id: Uuid,
    is_new: bool,
    client: &ClientInfo,
) -> AppResult<Json<AuthResponse>> {
    respond_with(s, id, is_new, client, None).await
}

async fn respond_with(
    s: &AppState,
    id: Uuid,
    is_new: bool,
    client: &ClientInfo,
    dev_email_link: Option<String>,
) -> AppResult<Json<AuthResponse>> {
    let banned: bool = sqlx::query_scalar("SELECT status = 'banned' FROM users WHERE id = $1")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    if banned {
        return Err(match decisions::ban_key(s, id).await? {
            Some(key) => AppError::Banned(key),
            None => AppError::Forbidden("This account was banned".into()),
        });
    }
    birthday::ensure_old_enough(s, id).await?;
    if is_new {
        crate::routes::site::auto_follow_new(s, id).await?;
    }
    if let Some(ticket) = second_step::ticket_for(s, id, is_new).await? {
        return Err(AppError::SecondStep(ticket));
    }
    start_and_answer(s, id, is_new, client, dev_email_link).await
}

/// Starts the session. Only for people who have passed every step.
pub async fn start_and_answer(
    s: &AppState,
    id: Uuid,
    is_new: bool,
    client: &ClientInfo,
    dev_email_link: Option<String>,
) -> AppResult<Json<AuthResponse>> {
    let token = start_session(s, id, client).await?;
    let device_token = sign_in_alerts::check(s, id, client).await;
    let user = load_me(s, id).await?;
    Ok(Json(AuthResponse {
        token,
        user,
        is_new,
        dev_email_link,
        device_token,
    }))
}

/// ADMIN_EMAILS only count once the person has proved they own the address. Without this,
/// anyone could sign up with an admin's email (before the admin does) and take over the site.
fn role_for(s: &AppState, email: Option<&str>, verified: bool) -> &'static str {
    match email {
        Some(e) if verified && s.config.admin_emails.iter().any(|a| a == &e.to_lowercase()) => {
            "admin"
        }
        _ => "user",
    }
}

/// Makes the account an admin if its verified email is listed in ADMIN_EMAILS.
pub async fn promote_listed_admin(s: &AppState, id: Uuid) -> AppResult<()> {
    if s.config.admin_emails.is_empty() {
        return Ok(());
    }
    let n = sqlx::query(
        "UPDATE users SET role = 'admin' WHERE id = $1 AND role <> 'admin' AND email_verified_at IS NOT NULL \
         AND lower(email::text) = ANY($2)",
    )
    .bind(id)
    .bind(&s.config.admin_emails)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n > 0 {
        tracing::info!(user = %id, "verified email is in ADMIN_EMAILS: now an admin");
    }
    Ok(())
}

/// Emails a fresh verification link to the account's current address. Returns the link
/// when the app may show it (dev mode without an email provider).
pub async fn email_verification(s: &AppState, id: Uuid) -> AppResult<Option<String>> {
    let row: Option<(Option<String>, String, bool)> = sqlx::query_as(
        "SELECT email::text, display_name, email_verified_at IS NOT NULL FROM users WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?;
    let Some((Some(email), name, false)) = row else {
        return Ok(None);
    };
    let token = mailer::issue_token(s, Purpose::Verify, id, &email).await?;
    let link = format!("{}/verify-email?token={token}", s.config.public_url);
    let mail = mailer::VERIFY.to(lang::of(s, id).await);
    mailer::send(s, Some(id), &email, &name, &mail, &link).await
}

async fn username_taken(s: &AppState, username: &str) -> AppResult<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM users WHERE username = $1)")
            .bind(username)
            .fetch_one(&s.db)
            .await?,
    )
}

/// Says whether a username can be picked, while someone is still typing it. When it's taken,
/// suggests one that is free. Not under /auth, where nginx allows far fewer requests.
pub async fn check_username(
    State(s): State<AppState>,
    client: ClientInfo,
    Path(name): Path<String>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("username:{}", client.ip), 200, 600).await?;
    let name = match validate::username(&name) {
        Ok(n) => n,
        Err(AppError::BadRequest(reason)) => {
            return Ok(Json(json!({ "available": false, "reason": reason })))
        }
        Err(e) => return Err(e),
    };
    if username_taken(&s, &name).await? {
        let suggestion = free_username(&s, &name).await?;
        return Ok(Json(
            json!({ "available": false, "reason": "That username is taken", "suggestion": suggestion }),
        ));
    }
    Ok(Json(json!({ "available": true })))
}

/// Picks a free username based on a hint, such as the start of an email address.
async fn free_username(s: &AppState, hint: &str) -> AppResult<String> {
    let mut base: String = hint
        .to_lowercase()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == '_')
        .take(24)
        .collect();
    if base.len() < 3 {
        base = format!("user{base}");
    }
    for attempt in 0..20 {
        let candidate = if attempt == 0 {
            base.clone()
        } else {
            format!("{base}{}", rand::thread_rng().gen_range(100..100000))
        };
        if validate::username(&candidate).is_ok() && !username_taken(s, &candidate).await? {
            return Ok(candidate);
        }
    }
    Ok(format!("user{}", Uuid::new_v4().simple()))
}

#[derive(Deserialize)]
struct RegisterBody {
    email: String,
    password: String,
    username: String,
    #[serde(default)]
    display_name: String,
    /// "2000-12-31". May only be left out in test mode.
    birth_date: Option<chrono::NaiveDate>,
    /// Needed under 18: a parent or guardian agreed.
    #[serde(default)]
    guardian_ok: bool,
    /// Required with the birthday.
    #[serde(default)]
    country: String,
}

async fn register(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<RegisterBody>,
) -> AppResult<Json<AuthResponse>> {
    ratelimit::check(&s, &format!("register:{}", client.ip), 20, 3600).await?;
    match b.birth_date {
        Some(born) => birthday::check_new(born, &b.country, b.guardian_ok)?,
        None if s.config.dev_mode => {}
        None => return Err(AppError::BadRequest("Enter your birthday".into())),
    }
    let email = validate::email(&b.email)?;
    validate::password(&b.password)?;
    let username = validate::username(&b.username)?;
    let display_name = validate::display_name(&b.display_name)?;
    crate::routes::site::ensure_signups_open(&s, Some(&email)).await?;
    let hash = hash_password(&b.password).await?;
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    sqlx::query("INSERT INTO users (id, username, display_name, email, password_hash, role, birth_date, guardian_ok_at, country, device_language) VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $8 THEN now() END, $9, $10)")
        .bind(id)
        .bind(&username)
        .bind(&display_name)
        .bind(&email)
        .bind(&hash)
        .bind(role_for(&s, Some(&email), false))
        .bind(b.birth_date)
        .bind(b.birth_date.is_some_and(birthday::is_minor))
        .bind(b.birth_date.map(|_| &b.country))
        .bind(client.lang.code())
        .execute(&mut *tx)
        .await?;
    birthday::protect(&mut tx, id).await?;
    tx.commit().await?;
    let link = email_verification(&s, id).await?;
    respond_with(&s, id, true, &client, link).await
}

#[derive(Deserialize)]
struct LoginBody {
    /// Email or username.
    identifier: String,
    password: String,
}

async fn login(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<LoginBody>,
) -> AppResult<Json<AuthResponse>> {
    let ident = b.identifier.trim().to_lowercase();
    if ident.len() > 254 || b.password.len() > 1000 {
        return Err(wrong_login());
    }
    // Slows password guessing. The strict limit is per account and address, so someone guessing
    // can't lock the real owner out; the looser one stops guesses spread over many addresses.
    ratelimit::check(&s, &format!("login:ip:{}", client.ip), 50, 900).await?;
    ratelimit::check(&s, &format!("login:pair:{ident}:{}", client.ip), 10, 900).await?;
    ratelimit::check(&s, &format!("login:acct:{ident}"), 100, 900).await?;
    let row: Option<(Uuid, Option<String>)> =
        sqlx::query_as("SELECT id, password_hash FROM users WHERE email = $1 OR username = $1")
            .bind(&ident)
            .fetch_optional(&s.db)
            .await?;
    let ok = match &row {
        Some((_, Some(hash))) => verify_password(&b.password, hash).await,
        _ => {
            verify_nothing(&b.password).await;
            false
        }
    };
    match row {
        Some((id, _)) if ok => respond(&s, id, false, &client).await,
        _ => Err(wrong_login()),
    }
}

fn wrong_login() -> AppError {
    AppError::BadRequest("Wrong username/email or password".into())
}

#[derive(Deserialize)]
struct PhoneStartBody {
    phone: String,
}

async fn phone_start(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<PhoneStartBody>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("otp:ip:{}", client.ip), 20, 3600).await?;
    if !s.config.dev_mode {
        return Err(AppError::BadRequest(
            "Phone sign-in isn't set up yet".into(),
        ));
    }
    let phone = validate::phone(&b.phone)?;
    let mut r = s.redis.clone();

    // One code per number per minute.
    let throttle_key = format!("otp:throttle:{phone}");
    let fresh: bool = redis::cmd("SET")
        .arg(&throttle_key)
        .arg(1)
        .arg("NX")
        .arg("EX")
        .arg(60)
        .query_async::<Option<String>>(&mut r)
        .await?
        .is_some();
    if !fresh {
        return Err(AppError::TooManyRequests(
            "Wait a minute before asking for another code".into(),
        ));
    }

    let code = format!("{:06}", rand::thread_rng().gen_range(0..1_000_000));
    let _: () = r
        .set_ex(format!("otp:code:{phone}"), &code, OTP_TTL_SECS)
        .await?;
    let _: () = r.del(format!("otp:attempts:{phone}")).await?;

    // No SMS provider yet: the code goes to the server log and back to the app.
    tracing::info!("[dev sms] login code for {phone}: {code}");
    Ok(Json(json!({ "sent": true, "dev_code": code })))
}

#[derive(Deserialize)]
struct PhoneVerifyBody {
    phone: String,
    code: String,
    /// Needed only the first time, to create the account.
    username: Option<String>,
    display_name: Option<String>,
}

async fn phone_verify(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<PhoneVerifyBody>,
) -> AppResult<Json<Value>> {
    let phone = validate::phone(&b.phone)?;
    let mut r = s.redis.clone();
    let code_key = format!("otp:code:{phone}");
    let attempts_key = format!("otp:attempts:{phone}");

    let attempts: i64 = r.incr(&attempts_key, 1).await?;
    let _: () = r.expire(&attempts_key, OTP_TTL_SECS as i64).await?;
    if attempts > OTP_MAX_ATTEMPTS {
        let _: () = r.del(&code_key).await?;
        return Err(AppError::TooManyRequests(
            "Too many tries. Ask for a new code".into(),
        ));
    }
    let stored: Option<String> = r.get(&code_key).await?;
    if stored.as_deref() != Some(b.code.trim()) {
        return Err(AppError::BadRequest(
            "That code is wrong or has expired".into(),
        ));
    }

    let existing: Option<Uuid> = sqlx::query_scalar("SELECT id FROM users WHERE phone = $1")
        .bind(&phone)
        .fetch_optional(&s.db)
        .await?;

    let (id, is_new) = match existing {
        Some(id) => (id, false),
        None => {
            let Some(username) = b.username.as_deref() else {
                // Keep the code so the app can resend it with a username.
                let _: () = r.decr(&attempts_key, 1).await?;
                return Ok(Json(json!({ "needs_profile": true })));
            };
            let username = validate::username(username)?;
            let display_name = validate::display_name(b.display_name.as_deref().unwrap_or(""))?;
            crate::routes::site::ensure_signups_open(&s, None).await?;
            let id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO users (id, username, display_name, phone) VALUES ($1, $2, $3, $4)",
            )
            .bind(id)
            .bind(&username)
            .bind(&display_name)
            .bind(&phone)
            .execute(&s.db)
            .await?;
            (id, true)
        }
    };
    let _: () = r.del(&[&code_key, &attempts_key]).await?;
    Ok(Json(
        serde_json::to_value(respond(&s, id, is_new, &client).await?.0)
            .map_err(|e| AppError::Internal(e.into()))?,
    ))
}

#[derive(Deserialize)]
pub struct GoogleBody {
    /// The ID token from Google Identity Services.
    credential: Option<String>,
    /// Dev mode only (no GOOGLE_CLIENT_ID set): pretend Google returned this account.
    dev_email: Option<String>,
    dev_name: Option<String>,
}

async fn google(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<GoogleBody>,
) -> AppResult<Json<AuthResponse>> {
    let (id, is_new) = google_account(&s, &client, &b).await?;
    respond(&s, id, is_new, &client).await
}

/// Checks what Google returned and finds, links or creates the account it belongs to.
/// Returns its id and whether it was just created. Doesn't sign anyone in.
pub async fn google_account(
    s: &AppState,
    client: &ClientInfo,
    b: &GoogleBody,
) -> AppResult<(Uuid, bool)> {
    ratelimit::check(s, &format!("google:{}", client.ip), 60, 900).await?;
    let info = match (&s.config.google_client_id, &b.credential) {
        (Some(client_id), Some(cred)) => crate::google::verify(s, client_id, cred).await?,
        (None, _) if !s.config.dev_mode => {
            return Err(AppError::BadRequest(
                "Google sign-in isn't set up yet".into(),
            ));
        }
        (None, _) => {
            let email = validate::email(b.dev_email.as_deref().unwrap_or(""))?;
            GoogleClaims {
                sub: format!("dev-{email}"),
                email: Some(email),
                email_verified: true,
                name: b.dev_name.clone(),
                picture: None,
            }
        }
        (Some(_), None) => return Err(AppError::BadRequest("Missing Google credential".into())),
    };

    if let Some(id) = sqlx::query_scalar::<_, Uuid>("SELECT id FROM users WHERE google_sub = $1")
        .bind(&info.sub)
        .fetch_optional(&s.db)
        .await?
    {
        return Ok((id, false));
    }

    let email = validate::email(info.email.as_deref().unwrap_or(""))?;
    // Link Google to an existing account with the same email. Google has proved this person
    // owns the address. If the account never proved it, whoever made it may not be this
    // person (someone can sign up with another's email and wait), so their password, phone
    // and sessions are dropped and the account becomes the Google user's alone.
    let existing: Option<(Uuid, bool)> =
        sqlx::query_as("SELECT id, email_verified_at IS NOT NULL FROM users WHERE email = $1")
            .bind(&email)
            .fetch_optional(&s.db)
            .await?;
    if let Some((id, verified)) = existing {
        let mut tx = s.db.begin().await?;
        if !verified {
            sqlx::query("UPDATE users SET password_hash = NULL, phone = NULL WHERE id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            )
            .bind(id)
            .execute(&mut *tx)
            .await?;
            tracing::info!(user = %id, "google claimed an unverified account: password, phone and sessions cleared");
        }
        sqlx::query(
            "UPDATE users SET google_sub = $2, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1",
        )
        .bind(id)
        .bind(&info.sub)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        if !verified {
            hub::close(s, id, Ended::All).await;
        }
        promote_listed_admin(s, id).await?;
        return Ok((id, false));
    }

    crate::routes::site::ensure_signups_open(s, Some(&email)).await?;
    let hint = email.split('@').next().unwrap_or("user");
    let username = free_username(s, hint).await?;
    let id = Uuid::now_v7();
    // Only https pictures from Google's own image host.
    let picture = info
        .picture
        .filter(|p| p.starts_with("https://") && p.contains(".googleusercontent.com/"));
    sqlx::query(
        "INSERT INTO users (id, username, display_name, email, google_sub, avatar_url, role, email_verified_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())",
    )
    .bind(id)
    .bind(&username)
    .bind(validate::display_name(info.name.as_deref().unwrap_or(""))?)
    .bind(&email)
    .bind(&info.sub)
    .bind(&picture)
    .bind(role_for(s, Some(&email), true))
    .execute(&s.db)
    .await?;
    Ok((id, true))
}

// ------------------------------------------------------------ email verification

/// Sends (again) the link that confirms the signed-in person's email.
async fn send_verification(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("verifymail:{}", user.id), 5, 3600).await?;
    let state: Option<(Option<String>, bool)> = sqlx::query_as(
        "SELECT email::text, email_verified_at IS NOT NULL FROM users WHERE id = $1",
    )
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    match state {
        Some((None, _)) | None => Err(AppError::BadRequest("Add an email address first".into())),
        Some((_, true)) => Ok(Json(json!({ "sent": false, "already_verified": true }))),
        Some((Some(email), false)) => {
            let link = email_verification(&s, user.id).await?;
            Ok(Json(
                json!({ "sent": true, "email": email, "dev_link": link }),
            ))
        }
    }
}

#[derive(Deserialize)]
struct TokenBody {
    token: String,
}

/// Opens a verification link. Works signed in or not (people open it on another device).
async fn confirm_email(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<TokenBody>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("verifytok:{}", client.ip), 30, 900).await?;
    let bad = || {
        AppError::BadRequest(
            "This link has expired or was already used. Ask for a new one in Settings".into(),
        )
    };
    let (id, email) = mailer::take_token(&s, Purpose::Verify, &b.token)
        .await?
        .ok_or_else(bad)?;
    // The address must still be the account's: a link to an old address proves nothing now.
    let done: Option<String> = sqlx::query_scalar(
        "UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() \
         WHERE id = $1 AND lower(email::text) = lower($2) RETURNING email::text",
    )
    .bind(id)
    .bind(&email)
    .fetch_optional(&s.db)
    .await?;
    let email = done.ok_or_else(bad)?;
    promote_listed_admin(&s, id).await?;
    Ok(Json(json!({ "verified": true, "email": email })))
}

// ------------------------------------------------------------ password reset

#[derive(Deserialize)]
struct ForgotBody {
    email: String,
}

/// Emails a reset link. Always answers the same way, so it can't be used to find out
/// which addresses have accounts.
async fn forgot_password(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<ForgotBody>,
) -> AppResult<Json<Value>> {
    let email = validate::email(&b.email)?;
    ratelimit::check(&s, &format!("forgot:ip:{}", client.ip), 20, 3600).await?;
    if s.config.smtp.is_none() && !s.config.dev_mode {
        return Err(AppError::BadRequest(
            "Password reset by email isn't set up yet. Ask an admin for help".into(),
        ));
    }
    let mut dev_link = None;
    // Quietly capped per address, so nobody can flood someone's inbox.
    if ratelimit::check(&s, &format!("forgot:email:{email}"), 3, 3600)
        .await
        .is_ok()
    {
        let row: Option<(Uuid, String, String)> =
            sqlx::query_as("SELECT id, display_name, status FROM users WHERE email = $1")
                .bind(&email)
                .fetch_optional(&s.db)
                .await?;
        if let Some((id, name, status)) = row {
            if status == "active" {
                let token = mailer::issue_token(&s, Purpose::Reset, id, &email).await?;
                let link = format!("{}/reset-password?token={token}", s.config.public_url);
                let mail = mailer::RESET.to(lang::of(&s, id).await);
                dev_link = mailer::send(&s, Some(id), &email, &name, &mail, &link).await?;
            }
        }
    }
    Ok(Json(json!({ "sent": true, "dev_link": dev_link })))
}

#[derive(Deserialize)]
struct ResetBody {
    token: String,
    new_password: String,
}

/// Sets a new password from a reset link, signs out every device and signs in here.
async fn reset_password(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<ResetBody>,
) -> AppResult<Json<AuthResponse>> {
    ratelimit::check(&s, &format!("resettok:{}", client.ip), 30, 900).await?;
    validate::password(&b.new_password)?;
    let bad = || {
        AppError::BadRequest(
            "This reset link has expired or was already used. Ask for a new one".into(),
        )
    };
    let (id, email) = mailer::take_token(&s, Purpose::Reset, &b.token)
        .await?
        .ok_or_else(bad)?;
    let hash = hash_password(&b.new_password).await?;
    let mut tx = s.db.begin().await?;
    // Opening the link proves they own the address, so it counts as verified too. If nobody
    // had proved it before, the account may have been made by someone else who is waiting for
    // the owner to turn up, so the other ways to sign in are dropped.
    let updated = sqlx::query(
        "UPDATE users SET password_hash = $2, \
         google_sub = CASE WHEN email_verified_at IS NOT NULL THEN google_sub END, \
         phone = CASE WHEN email_verified_at IS NOT NULL THEN phone END, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() \
         WHERE id = $1 AND lower(email::text) = lower($3)",
    )
    .bind(id)
    .bind(&hash)
    .bind(&email)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if updated == 0 {
        return Err(bad());
    }
    sqlx::query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    sign_in_alerts::forget(&s, id).await?;
    hub::close(&s, id, Ended::All).await;
    promote_listed_admin(&s, id).await?;
    respond(&s, id, false, &client).await
}
