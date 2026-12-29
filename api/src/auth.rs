use argon2::{
    password_hash::{phc::PasswordHash, PasswordHasher, PasswordVerifier},
    Argon2,
};
use axum::{
    extract::{FromRequestParts, OriginalUri},
    http::{request::Parts, Method},
};
use chrono::{DateTime, Utc};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{error::AppError, lang::Lang, state::AppState, web_session};

pub const TOKEN_DAYS: i64 = 30;

#[derive(Serialize, Deserialize)]
struct Claims {
    sub: Uuid,
    sid: Uuid,
    exp: i64,
}

/// Starts a login session and returns its token.
pub async fn start_session(
    s: &AppState,
    user_id: Uuid,
    client: &ClientInfo,
) -> Result<String, AppError> {
    let sid = Uuid::now_v7();
    sqlx::query("INSERT INTO sessions (id, user_id, user_agent, ip) VALUES ($1, $2, $3, $4)")
        .bind(sid)
        .bind(user_id)
        .bind(&client.user_agent)
        .bind(&client.ip)
        .execute(&s.db)
        .await?;
    let claims = Claims {
        sub: user_id,
        sid,
        exp: (Utc::now() + chrono::Duration::days(TOKEN_DAYS)).timestamp(),
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(s.config.jwt_secret.as_bytes()),
    )
    .map_err(|e| AppError::Internal(e.into()))
}

pub fn read_token(secret: &str, token: &str) -> Option<(Uuid, Uuid)> {
    decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
    )
    .ok()
    .map(|d| (d.claims.sub, d.claims.sid))
}

/// Password hashing is slow on purpose. It runs on the blocking pool, so a burst of logins
/// doesn't hold up every other request.
pub async fn hash_password(password: &str) -> Result<String, AppError> {
    let password = password.to_string();
    tokio::task::spawn_blocking(move || hash_now(&password))
        .await
        .map_err(|e| AppError::Internal(e.into()))?
}

pub async fn verify_password(password: &str, hash: &str) -> bool {
    let (password, hash) = (password.to_string(), hash.to_string());
    tokio::task::spawn_blocking(move || verify_now(&password, &hash))
        .await
        .unwrap_or(false)
}

/// Does the same work as a real check, so response time doesn't reveal which accounts exist.
pub async fn verify_nothing(password: &str) {
    static H: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let password = password.to_string();
    let _ = tokio::task::spawn_blocking(move || {
        let hash = H.get_or_init(|| hash_now("not-a-real-password").unwrap_or_default());
        verify_now(&password, hash)
    })
    .await;
}

fn hash_now(password: &str) -> Result<String, AppError> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|h| h.to_string())
        .map_err(|e| AppError::Internal(anyhow::anyhow!("hash: {e}")))
}

fn verify_now(password: &str, hash: &str) -> bool {
    PasswordHash::new(hash)
        .map(|h| {
            Argon2::default()
                .verify_password(password.as_bytes(), &h)
                .is_ok()
        })
        .unwrap_or(false)
}

/// The logged-in user. Rejects the request with 401 when there is no valid session,
/// and with 403 when the account is banned.
#[derive(Clone)]
pub struct AuthUser {
    pub id: Uuid,
    pub role: String,
    pub sid: Uuid,
    /// Until when they can only read, set while that is in the future.
    pub suspended_until: Option<DateTime<Utc>>,
}

impl AuthUser {
    /// Admins and moderators.
    pub fn is_team(&self) -> bool {
        self.role == "admin" || self.role == "moderator"
    }
}

/// Like AuthUser, but lets anonymous requests through.
pub struct MaybeUser(pub Option<AuthUser>);

/// An admin. Everyone else gets 403.
pub struct AdminUser(pub AuthUser);

/// A moderator or an admin. Everyone else gets 403.
pub struct ModUser(pub AuthUser);

/// Who is calling, for session records and rate limits.
pub struct ClientInfo {
    pub user_agent: String,
    pub ip: String,
    /// The web app, which keeps its sign-in in cookies.
    pub web: bool,
    /// The language the app is shown in there.
    pub lang: Lang,
    /// What this browser was given when an admin first signed in on it.
    pub device: Option<String>,
}

pub fn client_ip(parts: &Parts) -> String {
    // nginx sets X-Real-IP; take the first X-Forwarded-For entry otherwise.
    let h = |k: &str| {
        parts
            .headers
            .get(k)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    };
    h("x-real-ip")
        .or_else(|| {
            h("x-forwarded-for").and_then(|v| v.split(',').next().map(|s| s.trim().to_string()))
        })
        .unwrap_or_else(|| "unknown".into())
}

impl<S: Send + Sync> FromRequestParts<S> for ClientInfo {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let user_agent = parts
            .headers
            .get("user-agent")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .chars()
            .take(300)
            .collect();
        let lang = parts
            .headers
            .get("accept-language")
            .and_then(|v| v.to_str().ok())
            .map_or(Lang::EN, Lang::accepted);
        Ok(ClientInfo {
            lang,
            user_agent,
            ip: client_ip(parts),
            web: web_session::is_web_app(&parts.headers),
            device: web_session::device(parts),
        })
    }
}

pub fn bearer(parts: &Parts) -> Option<String> {
    if let Some(h) = parts
        .headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
    {
        return h.strip_prefix("Bearer ").map(|t| t.to_string());
    }
    None
}

pub async fn user_from_token(state: &AppState, token: &str) -> Result<AuthUser, AppError> {
    let (id, sid) = read_token(&state.config.jwt_secret, token).ok_or(AppError::Unauthorized)?;
    type Row = (String, String, bool, bool, Option<DateTime<Utc>>);
    let row: Option<Row> = sqlx::query_as(
        "SELECT u.role, u.status, s.revoked_at IS NULL, s.last_seen < now() - interval '5 minutes', \
           CASE WHEN u.suspended_until > now() THEN u.suspended_until END FROM users u JOIN sessions s ON s.user_id = u.id \
         WHERE u.id = $1 AND s.id = $2",
    )
    .bind(id)
    .bind(sid)
    .fetch_optional(&state.db)
    .await?;
    match row {
        None | Some((_, _, false, _, _)) => Err(AppError::Unauthorized),
        Some((_, status, _, _, _)) if status == "banned" => {
            Err(AppError::Forbidden("This account was banned".into()))
        }
        Some((role, _, _, stale, suspended_until)) => {
            // Cheap activity tracking for the admin dashboard: at most one write per 5 minutes.
            if stale {
                let _ = sqlx::query("UPDATE sessions SET last_seen = now() WHERE id = $1")
                    .bind(sid)
                    .execute(&state.db)
                    .await;
            }
            Ok(AuthUser {
                id,
                role,
                sid,
                suspended_until,
            })
        }
    }
}

/// The token itself, from the Authorization header.
pub struct BearerToken(pub String);

impl<S: Send + Sync> FromRequestParts<S> for BearerToken {
    type Rejection = AppError;
    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        bearer(parts).map(BearerToken).ok_or(AppError::Unauthorized)
    }
}

/// What someone who is suspended can still do: read, take their own things down, look after
/// their account and safety, and talk to the team. Everything that reaches other people is off,
/// including routes added later.
fn open_to_suspended(method: &Method, path: &str) -> bool {
    if matches!(
        *method,
        Method::GET | Method::HEAD | Method::OPTIONS | Method::DELETE
    ) {
        return true;
    }
    let parts: Vec<&str> = path.trim_matches('/').split('/').skip(1).collect();
    if parts == ["me", "avatar"] {
        return false;
    }
    matches!(
        parts.as_slice(),
        ["auth" | "me" | "support" | "notifications" | "reports" | "help" | "ads" | "ws" | "push", ..]
            // Their keys, so they can still read their chats on this and other devices.
            | ["e2ee", ..]
            | ["conversations", _, "read" | "prefs"]
            // Looking up what was shared in one, or replied to.
            | ["messages", "shared" | "quoted"]
            | ["users", _, "block" | "mute"]
            | ["stories", _, "view"]
            | ["views"]
            // Hanging up, if it happens in the middle of a call.
            | ["calls", _, "end" | "decline"]
            | ["group-calls", _, "leave" | "decline"]
    )
}

pub fn suspended(until: DateTime<Utc>) -> AppError {
    AppError::Forbidden(format!(
        "Your account is suspended until {date}. You can still read, but not post or write",
        date = until.format("%-d %B %Y")
    ))
}

async fn user_from_parts(parts: &Parts, state: &AppState) -> Result<Option<AuthUser>, AppError> {
    match bearer(parts).or_else(|| web_session::token(parts)) {
        None => Ok(None),
        Some(token) => user_from_token(state, &token).await.map(Some),
    }
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        if let Some(u) = parts.extensions.get::<AuthUser>() {
            return Ok(u.clone());
        }
        let u = user_from_parts(parts, state)
            .await?
            .ok_or(AppError::Unauthorized)?;
        if let Some(until) = u.suspended_until {
            let path = match parts.extensions.get::<OriginalUri>() {
                Some(OriginalUri(uri)) => uri.path(),
                None => parts.uri.path(),
            };
            if !open_to_suspended(&parts.method, path) {
                return Err(suspended(until));
            }
        }
        parts.extensions.insert(u.clone());
        Ok(u)
    }
}

impl FromRequestParts<AppState> for MaybeUser {
    type Rejection = AppError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        Ok(MaybeUser(
            user_from_parts(parts, state).await.unwrap_or(None),
        ))
    }
}

impl FromRequestParts<AppState> for AdminUser {
    type Rejection = AppError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let u = AuthUser::from_request_parts(parts, state).await?;
        if u.role != "admin" {
            return Err(AppError::Forbidden("Admins only".into()));
        }
        Ok(AdminUser(u))
    }
}

impl FromRequestParts<AppState> for ModUser {
    type Rejection = AppError;
    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let u = AuthUser::from_request_parts(parts, state).await?;
        if !u.is_team() {
            return Err(AppError::Forbidden("Moderators only".into()));
        }
        Ok(ModUser(u))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suspended_people_can_read_and_leave_but_not_write() {
        let can = |m: Method, p: &str| open_to_suspended(&m, p);
        assert!(can(Method::GET, "/api/posts"));
        assert!(can(Method::DELETE, "/api/posts/1"));
        assert!(can(Method::POST, "/api/me/decisions/1/appeal"));
        assert!(can(Method::POST, "/api/users/ana/block"));
        assert!(can(Method::POST, "/api/conversations/1/read"));
        assert!(can(Method::POST, "/api/messages/shared"));
        for path in [
            "/api/posts",
            "/api/posts/1/comments",
            "/api/conversations/1/messages",
            "/api/conversations",
            "/api/users/ana/follow",
            "/api/stories",
            "/api/media",
            "/api/meet",
            "/api/me/avatar",
            "/api/conversations/1/calls",
            "/api/calls/1/accept",
        ] {
            assert!(!can(Method::POST, path), "{path}");
        }
        assert!(!can(Method::PATCH, "/api/posts/1"));
        assert!(!can(Method::PUT, "/api/messages/1/reaction"));
    }

    #[test]
    fn passwords_round_trip_with_a_new_salt_each_time() {
        let (a, b) = (
            hash_now("password123").unwrap(),
            hash_now("password123").unwrap(),
        );
        assert_ne!(a, b);
        assert!(verify_now("password123", &a));
        assert!(!verify_now("password124", &a));
    }

    /// Made by argon2 0.5: people who signed up before the update must still get in.
    #[test]
    fn older_password_hashes_still_work() {
        let old = "$argon2id$v=19$m=19456,t=2,p=1$4p2cGCZ5xT84NYp0pjFv8Q$Wu9VuypKms9naXKOPMtJ/JD1+f3gbBIoTEzPRe/rTLg";
        assert!(verify_now("password123", old));
        assert!(!verify_now("password124", old));
    }
}
