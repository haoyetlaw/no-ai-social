//! Invite links. Everyone has one; a new person who joins with it and whoever sent it follow
//! each other straight away, so nobody starts with an empty feed. Sending the link is the
//! consent to follow back, so that only works for new accounts, once each.
//!
//! A link can be passed on to anyone, so it never gets a stranger past what its sender has set
//! (see `OPEN`): a private account is asked first, and someone who limits who can write to or call
//! them doesn't follow the new person by itself. That's always so for under-18s, whose settings
//! can't be open to everyone. It goes by those settings and not by age, or trying a link
//! would show who is under 18.

use axum::{
    extract::{Path, State},
    routing::get,
    Json, Router,
};
use rand::Rng;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AuthUser, ClientInfo, MaybeUser},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::notifications::{notify, retract, Target},
    state::AppState,
};

/// No 0/O/o or 1/I/l, so a link read off a screen types without mistakes.
const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LEN: usize = 10;
/// How many people a day can become mutual follows through one link. A link posted in public
/// shouldn't fill someone's feed with strangers.
const PER_DAY: i64 = 50;
/// Whether a sender (`u`) follows whoever joins with their link by itself. Following someone also
/// lets them write and call, so not when only people they follow may do that.
const OPEN: &str = "(NOT u.is_private AND u.dm_policy = 'everyone' AND u.call_policy = 'everyone')";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me/invite", get(mine).post(replace))
        .route("/invites/{code}", get(show).post(accept))
}

fn new_code() -> String {
    let mut r = rand::thread_rng();
    (0..CODE_LEN)
        .map(|_| ALPHABET[r.gen_range(0..ALPHABET.len())] as char)
        .collect()
}

fn gone() -> AppError {
    AppError::NotFound("This invite link doesn't work any more. Ask for a new one".into())
}

async fn describe(s: &AppState, user: Uuid, code: String) -> AppResult<Json<Value>> {
    let joined: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM invite_uses i JOIN users u ON u.id = i.user_id AND u.status = 'active' WHERE i.inviter_id = $1",
    )
    .bind(user)
    .fetch_one(&s.db)
    .await?;
    let base = s.config.public_url.trim_end_matches('/');
    Ok(Json(json!({
        "code": code, "url": format!("{base}/invite/{code}"), "joined": joined,
        "mutual": is_open(&s.db, user).await?,
    })))
}

/// See `OPEN`.
async fn is_open(db: impl sqlx::PgExecutor<'_>, sender: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT {OPEN} FROM users u WHERE u.id = $1"
    )))
    .bind(sender)
    .fetch_one(db)
    .await?)
}

/// Your link, made the first time you ask.
async fn mine(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let code: String = sqlx::query_scalar(
        "INSERT INTO invites (user_id, code) VALUES ($1, $2) \
         ON CONFLICT (user_id) DO UPDATE SET code = invites.code RETURNING code",
    )
    .bind(user.id)
    .bind(new_code())
    .fetch_one(&s.db)
    .await?;
    describe(&s, user.id, code).await
}

/// A new link. The old one stops working.
async fn replace(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("invite:{}", user.id), 20, 3600).await?;
    let code: String = sqlx::query_scalar(
        "INSERT INTO invites (user_id, code) VALUES ($1, $2) \
         ON CONFLICT (user_id) DO UPDATE SET code = EXCLUDED.code, created_at = now() RETURNING code",
    )
    .bind(user.id)
    .bind(new_code())
    .fetch_one(&s.db)
    .await?;
    describe(&s, user.id, code).await
}

/// Who a link is from. It rests while they're suspended, because they can't follow anyone then,
/// and doesn't work for someone they blocked (`viewer`), who can't find them anywhere else either.
async fn sender(s: &AppState, code: &str, viewer: Option<Uuid>) -> AppResult<UserSummary> {
    sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM invites i JOIN users u ON u.id = i.user_id AND u.status = 'active' \
         WHERE i.code = $1 AND COALESCE(u.suspended_until <= now(), true) \
           AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = u.id AND b.blocked_id = $2)"
    )))
    .bind(code)
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(gone)
}

/// Who an invite is from, for the page the link opens. No account needed.
async fn show(
    State(s): State<AppState>,
    client: ClientInfo,
    MaybeUser(viewer): MaybeUser,
    Path(code): Path<String>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("invite:see:{}", client.ip), 120, 600).await?;
    let from = sender(&s, &code, viewer.map(|v| v.id)).await?;
    let mutual = is_open(&s.db, from.id).await?;
    Ok(Json(json!({ "from": from, "mutual": mutual })))
}

/// Joins with a link: you and whoever sent it follow each other. When your account is private, as it
/// is for under-18s, they ask to follow you instead (`waiting`), because a link can come from anyone
/// and following shows them your posts. When theirs is private, you ask them (`asked`). They only
/// follow you when they're `OPEN` (`mutual`). `connected` is false when
/// this account isn't new or has used a link before; following is then up to each of them.
async fn accept(
    State(s): State<AppState>,
    user: AuthUser,
    Path(code): Path<String>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("invite:use:{}", user.id), 20, 3600).await?;
    let from = sender(&s, &code, Some(user.id)).await?;
    let mut tx = s.db.begin().await?;
    let connected = sqlx::query(
        "INSERT INTO invite_uses (user_id, inviter_id) SELECT u.id, $2 FROM users u \
         WHERE u.id = $1 AND $1 <> $2 AND u.created_at > now() - interval '7 days' AND NOT is_blocked($1, $2) \
           AND (SELECT count(*) FROM invite_uses WHERE inviter_id = $2 AND created_at > now() - interval '1 day') < $3 \
         ON CONFLICT DO NOTHING",
    )
    .bind(user.id)
    .bind(from.id)
    .bind(PER_DAY)
    .execute(&mut *tx)
    .await?
    .rows_affected()
        > 0;
    let (mut asked, mut mutual, mut waiting) = (false, false, false);
    if connected {
        mutual = is_open(&mut *tx, from.id).await?;
        asked = join_follow(&mut tx, user.id, from.id).await? == "pending";
        waiting = mutual && join_follow(&mut tx, from.id, user.id).await? == "pending";
    }
    tx.commit().await?;
    if connected {
        // One of them may have asked to follow the other before.
        retract(&s, from.id, user.id, "follow_request", Target::default()).await;
        let kind = if asked { "follow_request" } else { "follow" };
        notify(&s, from.id, user.id, kind, Target::default()).await;
        if mutual {
            retract(&s, user.id, from.id, "follow_request", Target::default()).await;
        }
        if waiting {
            notify(&s, user.id, from.id, "follow_request", Target::default()).await;
        }
    }
    Ok(Json(
        json!({ "from": from, "connected": connected, "mutual": mutual, "asked": asked, "waiting": waiting }),
    ))
}

/// Follows someone, or asks to when they're private. Returns which of the two it now is.
async fn join_follow(
    db: &mut sqlx::PgConnection,
    follower: Uuid,
    followee: Uuid,
) -> AppResult<String> {
    Ok(sqlx::query_scalar(
        "INSERT INTO follows (follower_id, followee_id, status) \
         SELECT $1, u.id, CASE WHEN u.is_private THEN 'pending' ELSE 'accepted' END FROM users u WHERE u.id = $2 \
         ON CONFLICT (follower_id, followee_id) DO UPDATE \
           SET status = CASE follows.status WHEN 'accepted' THEN 'accepted' ELSE EXCLUDED.status END \
         RETURNING status",
    )
    .bind(follower)
    .bind(followee)
    .fetch_one(db)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_easy_to_type_and_differ() {
        let (a, b) = (new_code(), new_code());
        assert_eq!(a.len(), CODE_LEN);
        assert_ne!(a, b);
        assert!(!a.contains(['0', 'O', 'o', '1', 'I', 'l']));
    }
}
