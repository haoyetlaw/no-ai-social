//! Sign-in details and account controls: password, email, phone, sessions,
//! downloading your data and deleting your account.
#![allow(clippy::type_complexity)] // row tuples read straight from SQL
use axum::{
    extract::{Path, State},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use rand::Rng;
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    accounts,
    auth::{hash_password, verify_password, AuthUser},
    error::{AppError, AppResult},
    hub::{self, Ended},
    models::{Me, ME_COLUMNS},
    ratelimit,
    state::AppState,
    validate,
};

const CODE_TTL: u64 = 600;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me/password", post(change_password))
        .route("/me/email", post(change_email))
        .route("/me/phone/start", post(phone_start))
        .route("/me/phone/verify", post(phone_verify))
        .route("/me/phone", delete(remove_phone))
        .route("/me/sessions", get(sessions).delete(end_other_sessions))
        .route("/me/sessions/{id}", delete(end_session))
        .route("/me/export", get(export))
        .route("/me/delete", post(delete_account))
}

async fn load_me(s: &AppState, id: Uuid) -> AppResult<Me> {
    Ok(
        sqlx::query_as::<_, Me>(&format!("SELECT {ME_COLUMNS} FROM users WHERE id = $1"))
            .bind(id)
            .fetch_one(&s.db)
            .await?,
    )
}

/// Checks the current password when the account has one. Accounts made with
/// Google or a phone number have none, so there is nothing to check.
async fn check_password(s: &AppState, user: &AuthUser, given: Option<&str>) -> AppResult<()> {
    ratelimit::check(s, &format!("pwcheck:{}", user.id), 10, 900).await?;
    let hash: Option<String> = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    match hash {
        None => Ok(()),
        Some(h) if verify_password(given.unwrap_or(""), &h).await => Ok(()),
        Some(_) => Err(AppError::BadRequest(
            "Your current password isn't right".into(),
        )),
    }
}

#[derive(Deserialize)]
struct PasswordBody {
    #[serde(default)]
    current_password: Option<String>,
    new_password: String,
}

/// Sets or changes the password, then signs out every other device.
async fn change_password(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<PasswordBody>,
) -> AppResult<Json<Me>> {
    check_password(&s, &user, b.current_password.as_deref()).await?;
    validate::password(&b.new_password)?;
    let hash = hash_password(&b.new_password).await?;
    sqlx::query("UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1")
        .bind(user.id)
        .bind(hash)
        .execute(&s.db)
        .await?;
    revoke_others(&s, &user).await?;
    Ok(Json(load_me(&s, user.id).await?))
}

#[derive(Deserialize)]
struct EmailBody {
    email: String,
    #[serde(default)]
    password: Option<String>,
}

async fn change_email(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<EmailBody>,
) -> AppResult<Json<Value>> {
    check_password(&s, &user, b.password.as_deref()).await?;
    let email = validate::email(&b.email)?;
    let taken: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE email = $1 AND id <> $2)")
            .bind(&email)
            .bind(user.id)
            .fetch_one(&s.db)
            .await?;
    if taken {
        return Err(AppError::Conflict(
            "An account with that email already exists".into(),
        ));
    }
    // A new address starts unverified. Unchanged addresses keep their state.
    sqlx::query(
        "UPDATE users SET email_verified_at = CASE WHEN lower(email::text) = $2 THEN email_verified_at END, \
         email = $2, updated_at = now() WHERE id = $1",
    )
    .bind(user.id)
    .bind(&email)
    .execute(&s.db)
    .await?;
    // ADMIN_EMAILS only grant admin once the new address is verified (see auth::promote_listed_admin).
    let dev_link = crate::routes::auth::email_verification(&s, user.id).await?;
    let mut me = serde_json::to_value(load_me(&s, user.id).await?)
        .map_err(|e| AppError::Internal(e.into()))?;
    if let Some(l) = dev_link {
        me["dev_email_link"] = Value::String(l);
    }
    Ok(Json(me))
}

#[derive(Deserialize)]
struct PhoneStart {
    phone: String,
}

/// Sends a code to a new phone number. Without an SMS provider (test mode),
/// the code comes back in the response.
async fn phone_start(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<PhoneStart>,
) -> AppResult<Json<Value>> {
    if !s.config.dev_mode {
        return Err(AppError::BadRequest(
            "Text messages aren't set up yet, so phone numbers can't be added".into(),
        ));
    }
    ratelimit::check(&s, &format!("mephone:{}", user.id), 10, 3600).await?;
    let phone = validate::phone(&b.phone)?;
    let taken: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE phone = $1 AND id <> $2)")
            .bind(&phone)
            .bind(user.id)
            .fetch_one(&s.db)
            .await?;
    if taken {
        return Err(AppError::Conflict(
            "An account with that phone number already exists".into(),
        ));
    }
    let code = format!("{:06}", rand::thread_rng().gen_range(0..1_000_000));
    let mut r = s.redis.clone();
    let _: () = r
        .set_ex(
            format!("mephone:{}", user.id),
            format!("{phone}:{code}"),
            CODE_TTL,
        )
        .await?;
    tracing::info!("[dev sms] phone change code for {phone}: {code}");
    Ok(Json(json!({ "sent": true, "dev_code": code })))
}

#[derive(Deserialize)]
struct PhoneVerify {
    phone: String,
    code: String,
}

async fn phone_verify(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<PhoneVerify>,
) -> AppResult<Json<Me>> {
    ratelimit::check(&s, &format!("mephonev:{}", user.id), 10, 600).await?;
    let phone = validate::phone(&b.phone)?;
    let mut r = s.redis.clone();
    let stored: Option<String> = r.get(format!("mephone:{}", user.id)).await?;
    if stored.as_deref() != Some(format!("{phone}:{}", b.code.trim()).as_str()) {
        return Err(AppError::BadRequest(
            "That code isn't right or has expired".into(),
        ));
    }
    let _: () = r.del(format!("mephone:{}", user.id)).await?;
    sqlx::query("UPDATE users SET phone = $2, updated_at = now() WHERE id = $1")
        .bind(user.id)
        .bind(&phone)
        .execute(&s.db)
        .await?;
    Ok(Json(load_me(&s, user.id).await?))
}

/// Removes the phone number, as long as there's still another way to sign in.
async fn remove_phone(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Me>> {
    let n = sqlx::query(
        "UPDATE users SET phone = NULL, updated_at = now() WHERE id = $1 \
         AND ((email IS NOT NULL AND password_hash IS NOT NULL) OR google_sub IS NOT NULL)",
    )
    .bind(user.id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::BadRequest(
            "Add an email and password first, so you can still sign in".into(),
        ));
    }
    Ok(Json(load_me(&s, user.id).await?))
}

#[derive(Serialize, sqlx::FromRow)]
struct SessionRow {
    id: Uuid,
    user_agent: String,
    ip: String,
    created_at: DateTime<Utc>,
    last_seen: DateTime<Utc>,
    #[sqlx(default)]
    current: bool,
}

/// Where you're signed in.
async fn sessions(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Vec<SessionRow>>> {
    let mut rows = sqlx::query_as::<_, SessionRow>(
        "SELECT id, user_agent, ip, created_at, last_seen FROM sessions \
         WHERE user_id = $1 AND revoked_at IS NULL AND last_seen > now() - interval '30 days' ORDER BY last_seen DESC LIMIT 50",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    for r in rows.iter_mut() {
        r.current = r.id == user.sid;
    }
    Ok(Json(rows))
}

async fn revoke_others(s: &AppState, user: &AuthUser) -> AppResult<u64> {
    let n = sqlx::query(
        "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL",
    )
    .bind(user.id)
    .bind(user.sid)
    .execute(&s.db)
    .await?
    .rows_affected();
    hub::close(s, user.id, Ended::AllExcept(user.sid)).await;
    Ok(n)
}

async fn end_other_sessions(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let n = revoke_others(&s, &user).await?;
    Ok(Json(json!({ "ended": n })))
}

async fn end_session(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    hub::close(&s, user.id, Ended::Only(id)).await;
    Ok(Json(json!({ "ok": true })))
}

/// Everything you've shared, as one JSON file.
async fn export(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("export:{}", user.id), 5, 3600).await?;
    let me = load_me(&s, user.id).await?;
    let posts: Vec<(Uuid, String, String, String, DateTime<Utc>, Vec<String>)> = sqlx::query_as(
        "SELECT p.id, p.kind, p.title, p.caption, p.created_at, \
           COALESCE(array_agg(m.url ORDER BY pm.position) FILTER (WHERE m.url IS NOT NULL), '{}') \
         FROM posts p LEFT JOIN post_media pm ON pm.post_id = p.id LEFT JOIN media m ON m.id = pm.media_id \
         WHERE p.author_id = $1 AND p.status IN ('active', 'draft') GROUP BY p.id ORDER BY p.created_at",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let comments: Vec<(Uuid, Uuid, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, post_id, body, created_at FROM comments WHERE author_id = $1 AND status = 'active' ORDER BY created_at",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let following: Vec<String> = sqlx::query_scalar(
        "SELECT u.username::text FROM follows f JOIN users u ON u.id = f.followee_id WHERE f.follower_id = $1 AND f.status = 'accepted'",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    let followers: Vec<String> = sqlx::query_scalar(
        "SELECT u.username::text FROM follows f JOIN users u ON u.id = f.follower_id WHERE f.followee_id = $1 AND f.status = 'accepted'",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({
        "exported_at": Utc::now(),
        "account": me,
        "posts": posts.into_iter().map(|(id, kind, title, caption, at, media)| json!({
            "id": id, "kind": kind, "title": title, "caption": caption, "created_at": at, "media": media
        })).collect::<Vec<_>>(),
        "comments": comments.into_iter().map(|(id, post, body, at)| json!({
            "id": id, "post_id": post, "body": body, "created_at": at
        })).collect::<Vec<_>>(),
        "following": following,
        "followers": followers,
    })))
}

#[derive(Deserialize)]
struct DeleteBody {
    /// Type your username to confirm.
    confirm: String,
    #[serde(default)]
    password: Option<String>,
}

/// Deletes the account and everything in it. This can't be undone.
async fn delete_account(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<DeleteBody>,
) -> AppResult<Json<Value>> {
    let username: String = sqlx::query_scalar("SELECT username::text FROM users WHERE id = $1")
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    if b.confirm.trim().trim_start_matches('@').to_lowercase() != username.to_lowercase() {
        return Err(AppError::BadRequest(
            "Type your username exactly to confirm".into(),
        ));
    }
    check_password(&s, &user, b.password.as_deref()).await?;
    if user.role == "admin" {
        let admins: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM users WHERE role = 'admin' AND status = 'active'",
        )
        .fetch_one(&s.db)
        .await?;
        if admins <= 1 {
            return Err(AppError::BadRequest(
                "You're the only admin. Make someone else an admin first".into(),
            ));
        }
    }
    accounts::delete(&s, &[user.id]).await?;
    Ok(Json(json!({ "deleted": true })))
}
