//! "Met in person": two people standing together swap a short one-time code. Neither can claim it
//! alone. It shows that two accounts agreed they met, not that they did: a code can be read out over
//! the phone, and one person can hold two accounts. So the app says who someone met, and lets
//! people judge by who that is.

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AuthUser, MaybeUser},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::notifications::{notify, Target},
    state::AppState,
};

/// How long a code works, in seconds.
pub const CODE_TTL: u64 = 300;
/// No 0/O or 1/I, so it reads aloud and types without mistakes.
const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me/meet-code", post(new_code))
        .route("/meet", post(redeem))
        .route("/users/{username}/met", get(met_list))
}

fn code() -> String {
    let mut r = rand::thread_rng();
    (0..6)
        .map(|_| ALPHABET[r.gen_range(0..ALPHABET.len())] as char)
        .collect()
}

pub fn normalize(c: &str) -> String {
    c.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

async fn new_code(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("meetcode:{}", user.id), 60, 3600).await?;
    let mut r = s.redis.clone();
    // One live code per person: a new one replaces the old.
    let old: Option<String> =
        redis::AsyncCommands::get(&mut r, format!("meetby:{}", user.id)).await?;
    if let Some(old) = old {
        let _: () = redis::AsyncCommands::del(&mut r, format!("meet:{old}")).await?;
    }
    let c = code();
    let _: () =
        redis::AsyncCommands::set_ex(&mut r, format!("meet:{c}"), user.id.to_string(), CODE_TTL)
            .await?;
    let _: () =
        redis::AsyncCommands::set_ex(&mut r, format!("meetby:{}", user.id), &c, CODE_TTL).await?;
    Ok(Json(json!({ "code": c, "expires_in": CODE_TTL })))
}

#[derive(Deserialize)]
struct Redeem {
    code: String,
}

async fn redeem(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Redeem>,
) -> AppResult<Json<Value>> {
    // Few tries, so codes can't be guessed.
    ratelimit::check(&s, &format!("meet:{}", user.id), 20, 3600).await?;
    let c = normalize(&b.code);
    let mut r = s.redis.clone();
    let owner: Option<String> = redis::AsyncCommands::get(&mut r, format!("meet:{c}")).await?;
    let other: Uuid = owner.and_then(|o| o.parse().ok()).ok_or_else(|| {
        AppError::BadRequest("That code isn't right or has run out. Ask for a fresh one".into())
    })?;
    if other == user.id {
        return Err(AppError::BadRequest(
            "That's your own code. Let the other person type it".into(),
        ));
    }
    let blocked: bool = sqlx::query_scalar("SELECT is_blocked($1, $2)")
        .bind(other)
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    if blocked {
        return Err(AppError::BadRequest(
            "That code isn't right or has run out. Ask for a fresh one".into(),
        ));
    }
    // Used up.
    let _: () = redis::AsyncCommands::del(&mut r, format!("meet:{c}")).await?;
    let _: () = redis::AsyncCommands::del(&mut r, format!("meetby:{other}")).await?;
    let (a, z) = if user.id < other {
        (user.id, other)
    } else {
        (other, user.id)
    };
    let new =
        sqlx::query("INSERT INTO meetings (user_a, user_b) VALUES ($1, $2) ON CONFLICT DO NOTHING")
            .bind(a)
            .bind(z)
            .execute(&s.db)
            .await?
            .rows_affected()
            > 0;
    let person = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM users u WHERE u.id = $1"
    )))
    .bind(other)
    .fetch_one(&s.db)
    .await?;
    if new {
        notify(&s, other, user.id, "met", Target::default()).await;
    }
    Ok(Json(json!({ "user": person, "new": new })))
}

/// Everyone this person has met in person, most recent first.
async fn met_list(
    State(s): State<AppState>,
    MaybeUser(viewer): MaybeUser,
    Path(username): Path<String>,
) -> AppResult<Json<Vec<UserSummary>>> {
    let viewer = viewer.map(|v| v.id);
    let (id, visible): (Uuid, bool) = sqlx::query_as(
        "SELECT id, can_see($2, id) FROM users WHERE username = $1 AND status = 'active' AND ($2::uuid IS NULL OR NOT is_blocked(id, $2))",
    )
    .bind(username.trim())
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))?;
    if !visible {
        return Err(AppError::Forbidden("This account is private".into()));
    }
    let rows = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM meetings m \
         JOIN users u ON u.id = CASE WHEN m.user_a = $1 THEN m.user_b ELSE m.user_a END \
         WHERE (m.user_a = $1 OR m.user_b = $1) AND u.status = 'active' \
           AND ($2::uuid IS NULL OR NOT is_blocked(u.id, $2)) \
         ORDER BY m.met_at DESC LIMIT 200"
    )))
    .bind(id)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_readable() {
        for _ in 0..50 {
            let c = code();
            assert_eq!(c.len(), 6);
            assert!(c.bytes().all(|b| ALPHABET.contains(&b)));
        }
        assert_eq!(normalize(" ab3-k9x "), "AB3K9X");
    }
}
