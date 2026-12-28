//! One-to-one voice and video calls over WebRTC. Groups have their own: see `group_calls`.
//!
//! The API only rings, relays signaling and hands out TURN logins. Audio and video go
//! straight between the two browsers when they can reach each other, or through the TURN
//! server when they can't. Either way WebRTC encrypts media with DTLS-SRTP, and the TURN
//! server only forwards packets it cannot decrypt. The app also seals its offer and answer
//! (which carry the DTLS fingerprints) with the same device keys as encrypted messages,
//! so the server can't quietly put itself in the middle of a call.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::{DateTime, Utc};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::Sha1;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    hub,
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::{group_calls, messages},
    state::AppState,
};

/// How long a call rings before it counts as missed.
pub const RING_SECS: u64 = 45;
/// TURN logins last this long; a call that outlasts it keeps its relay.
const TURN_TTL_SECS: u64 = 12 * 3600;
/// Largest signaling payload (an SDP offer is a few KB).
pub const MAX_SIGNAL: usize = 32_000;

/// Whether user `u` may be in a call: not banned, suspended or locked for their age.
pub const CAN_TALK: &str =
    "u.status = 'active' AND u.too_young_at IS NULL AND COALESCE(u.suspended_until <= now(), true)";

/// SQL condition: user `u` lets `caller` (a bind) call them.
pub fn takes_calls_from(caller: &str) -> String {
    format!(
        "(u.call_policy = 'everyone' OR (u.call_policy = 'following' AND EXISTS (SELECT 1 FROM follows f \
          WHERE f.follower_id = u.id AND f.followee_id = {caller} AND f.status = 'accepted')))"
    )
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/calls/ice-servers", get(ice_servers))
        .route("/calls/active", get(active))
        .route("/conversations/{id}/calls", post(start))
        .route("/calls/{id}", get(get_one))
        .route("/calls/{id}/accept", post(accept))
        .route("/calls/{id}/decline", post(decline))
        .route("/calls/decline", post(decline_from_ring))
        .route("/calls/{id}/end", post(end))
        .route("/calls/{id}/signal", post(signal))
        .route("/calls/{id}/alive", post(alive))
}

/// A TURN login in the format coturn's `use-auth-secret` expects:
/// username "<expiry>:<user>", password base64(HMAC-SHA1(secret, username)).
pub fn turn_login(secret: &str, user: Uuid, now_secs: u64) -> (String, String) {
    let username = format!("{}:{}", now_secs + TURN_TTL_SECS, user.simple());
    let mut mac =
        Hmac::<Sha1>::new_from_slice(secret.as_bytes()).expect("HMAC takes keys of any size");
    mac.update(username.as_bytes());
    (username, B64.encode(mac.finalize().into_bytes()))
}

async fn ice_servers(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let mut servers = vec![json!({ "urls": s.config.stun_urls })];
    if let Some(secret) = &s.config.turn_secret {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let (username, credential) = turn_login(secret, user.id, now);
        servers.push(json!({
            "urls": s.config.turn_urls,
            "username": username,
            "credential": credential,
        }));
    }
    Ok(Json(
        json!({ "ice_servers": servers, "ttl": TURN_TTL_SECS }),
    ))
}

#[derive(sqlx::FromRow)]
struct CallRow {
    id: Uuid,
    conversation_id: Uuid,
    caller_id: Option<Uuid>,
    callee_id: Option<Uuid>,
    kind: String,
    status: String,
    caller_client: String,
    callee_client: Option<String>,
    created_at: DateTime<Utc>,
    answered_at: Option<DateTime<Utc>>,
    ended_at: Option<DateTime<Utc>>,
}

const CALL_COLS: &str = "id, conversation_id, caller_id, callee_id, kind, status, caller_client, callee_client, created_at, answered_at, ended_at";

#[derive(Serialize)]
struct CallView {
    id: Uuid,
    conversation_id: Uuid,
    kind: String,
    status: String,
    caller: Option<UserSummary>,
    callee: Option<UserSummary>,
    caller_client: String,
    callee_client: Option<String>,
    created_at: DateTime<Utc>,
    answered_at: Option<DateTime<Utc>>,
}

async fn view(s: &AppState, c: CallRow) -> AppResult<CallView> {
    let ids: Vec<Uuid> = [c.caller_id, c.callee_id].into_iter().flatten().collect();
    let users = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM users u WHERE u.id = ANY($1)"
    )))
    .bind(&ids)
    .fetch_all(&s.db)
    .await?;
    let find = |id: Option<Uuid>| id.and_then(|id| users.iter().find(|u| u.id == id).cloned());
    Ok(CallView {
        id: c.id,
        conversation_id: c.conversation_id,
        kind: c.kind,
        status: c.status,
        caller: find(c.caller_id),
        callee: find(c.callee_id),
        caller_client: c.caller_client,
        callee_client: c.callee_client,
        created_at: c.created_at,
        answered_at: c.answered_at,
    })
}

async fn load(s: &AppState, id: Uuid, user: Uuid) -> AppResult<CallRow> {
    sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_COLS} FROM calls WHERE id = $1 AND (caller_id = $2 OR callee_id = $2)"
    )))
    .bind(id)
    .bind(user)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That call is over".into()))
}

fn people(c: &CallRow) -> Vec<Uuid> {
    [c.caller_id, c.callee_id].into_iter().flatten().collect()
}

/// A browser tab's own id: letters, digits and dashes, up to 64.
pub fn valid_client(c: &str) -> bool {
    !c.is_empty() && c.len() <= 64 && c.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
}

#[derive(Deserialize)]
struct NewCall {
    kind: String,
    client_id: String,
}

async fn start(
    State(s): State<AppState>,
    user: AuthUser,
    Path(conv): Path<Uuid>,
    Json(b): Json<NewCall>,
) -> AppResult<Json<CallView>> {
    ratelimit::check(&s, &format!("call:{}", user.id), 60, 3600).await?;
    if !["audio", "video"].contains(&b.kind.as_str()) || !valid_client(&b.client_id) {
        return Err(AppError::BadRequest("Pick a voice or video call".into()));
    }
    let (is_group, members): (bool, Vec<Uuid>) = sqlx::query_as(
        "SELECT c.is_group, array_agg(cm.user_id) FROM conversations c \
         JOIN conversation_members cm ON cm.conversation_id = c.id WHERE c.id = $1 GROUP BY c.id",
    )
    .bind(conv)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That chat doesn't exist".into()))?;
    if !members.contains(&user.id) {
        return Err(AppError::NotFound("That chat doesn't exist".into()));
    }
    if is_group || members.len() != 2 {
        return Err(AppError::BadRequest(
            "This is a group: start a group call instead".into(),
        ));
    }
    let callee = members
        .into_iter()
        .find(|u| *u != user.id)
        .unwrap_or_default();
    let blocked: bool = sqlx::query_scalar("SELECT is_blocked($1, $2)")
        .bind(user.id)
        .bind(callee)
        .fetch_one(&s.db)
        .await?;
    if blocked {
        return Err(AppError::Forbidden("You can't call this account".into()));
    }
    close_stale(&s).await?;
    let mut tx = s.db.begin().await?;
    lock_people(&mut tx, &[user.id, callee]).await?;
    // They called you a moment ago, before your app could ring: that's the same call, picked up.
    if let Some(row) = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE calls SET status = 'active', answered_at = now(), callee_client = $3 \
         WHERE caller_id = $1 AND callee_id = $2 AND status = 'ringing' RETURNING {CALL_COLS}"
    )))
    .bind(callee)
    .bind(user.id)
    .bind(&b.client_id)
    .fetch_optional(&mut *tx)
    .await?
    {
        tx.commit().await?;
        return Ok(Json(picked_up(&s, row, user.id).await?));
    }
    let can_answer: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT EXISTS (SELECT 1 FROM users u WHERE u.id = $1 AND {CAN_TALK} AND {})",
        takes_calls_from("$2")
    )))
    .bind(callee)
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    // The same words whatever the reason, so nobody learns about their settings or age.
    if !can_answer {
        return Err(AppError::Conflict("They can't take calls right now".into()));
    }
    // The app asks again when the answer to its first try got lost.
    if let Some(row) = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_COLS} FROM calls WHERE caller_id = $1 AND callee_id = $2 AND caller_client = $3 \
         AND status IN ('ringing', 'active')"
    )))
    .bind(user.id)
    .bind(callee)
    .bind(&b.client_id)
    .fetch_optional(&mut *tx)
    .await?
    {
        tx.commit().await?;
        return Ok(Json(view(&s, row).await?));
    }
    if in_call(&mut tx, user.id, None).await? {
        return Err(AppError::Conflict("You're already in a call".into()));
    }
    let busy = in_call(&mut tx, callee, None).await?;
    let id = Uuid::now_v7();
    let row = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "INSERT INTO calls (id, conversation_id, caller_id, callee_id, kind, status, caller_client, ended_at) \
         VALUES ($1,$2,$3,$4,$5,$6,$7, CASE WHEN $6 = 'busy' THEN now() END) RETURNING {CALL_COLS}"
    )))
    .bind(id)
    .bind(conv)
    .bind(user.id)
    .bind(callee)
    .bind(&b.kind)
    .bind(if busy { "busy" } else { "ringing" })
    .bind(&b.client_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    if busy {
        messages::call_log(
            &s,
            conv,
            user.id,
            &json!({ "kind": b.kind, "status": "missed", "seconds": 0 }),
        )
        .await?;
        return Err(AppError::Conflict("They're on another call".into()));
    }
    let v = view(&s, row).await?;
    hub::publish(
        &s,
        &[user.id, callee],
        &json!({ "type": "call", "event": "ring", "call": v }),
    )
    .await;
    crate::push::call(&s, id, conv, user.id, callee, b.kind == "video");
    // Nobody picked up: it's a missed call.
    let s2 = s.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(RING_SECS)).await;
        if let Err(e) = finish(&s2, id, None, "missed", "no_answer").await {
            tracing::warn!("closing unanswered call failed: {e}");
        }
    });
    Ok(Json(v))
}

/// Makes calls that start or are joined at the same moment go one after another when they have
/// someone in common, so nobody ends up in two.
pub async fn lock_people(db: &mut sqlx::PgConnection, who: &[Uuid]) -> AppResult<()> {
    sqlx::query("SELECT 1 FROM users WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE")
        .bind(who)
        .execute(db)
        .await?;
    Ok(())
}

/// Whether someone is on the phone, one-to-one or in a group. `except` is a group call that
/// doesn't count, for joining it again.
pub async fn in_call(
    db: &mut sqlx::PgConnection,
    who: Uuid,
    except: Option<Uuid>,
) -> AppResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM calls WHERE status IN ('ringing', 'active') AND (caller_id = $1 OR callee_id = $1)) \
             OR EXISTS (SELECT 1 FROM group_call_people WHERE user_id = $1 AND state = 'joined' \
                        AND alive_at > now() - interval '90 seconds' AND call_id IS DISTINCT FROM $2)",
    )
    .bind(who)
    .bind(except)
    .fetch_one(db)
    .await?)
}

/// Calls the app never closed (a crashed tab, a lost connection, a restart of the API while it
/// rang) end after a while, so nobody is stuck with "You're already in a call" and a missed call
/// still shows in the chat. Apps check in every 30 seconds; calls from older apps never do and
/// get the long limit. Runs regularly, and safely on several instances at once.
pub async fn close_stale(s: &AppState) -> AppResult<()> {
    let rows = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE calls SET status = CASE status WHEN 'ringing' THEN 'missed' ELSE 'ended' END, \
           ended_at = CASE status WHEN 'active' THEN coalesce(alive_at, now()) ELSE now() END \
         WHERE (status = 'ringing' AND created_at < now() - interval '1 minute') \
            OR (status = 'active' AND (alive_at < now() - interval '90 seconds' \
                OR answered_at < now() - interval '12 hours')) RETURNING {CALL_COLS}"
    )))
    .fetch_all(&s.db)
    .await?;
    for c in rows {
        let reason = if c.answered_at.is_some() {
            "lost"
        } else {
            "no_answer"
        };
        tell_over(s, c, None, reason).await?;
    }
    Ok(())
}

async fn get_one(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<CallView>> {
    let c = load(&s, id, user.id).await?;
    Ok(Json(view(&s, c).await?))
}

/// The call that's ringing or going on for you, so a reloaded tab can show it.
async fn active(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    close_stale(&s).await?;
    let row = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_COLS} FROM calls WHERE status IN ('ringing', 'active') AND (caller_id = $1 OR callee_id = $1) \
         ORDER BY created_at DESC LIMIT 1"
    )))
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    let call = match row {
        Some(r) => Some(view(&s, r).await?),
        None => None,
    };
    Ok(Json(json!({ "call": call })))
}

#[derive(Deserialize)]
struct Accept {
    client_id: String,
}

async fn accept(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Accept>,
) -> AppResult<Json<CallView>> {
    if !valid_client(&b.client_id) {
        return Err(AppError::BadRequest("Unknown app".into()));
    }
    let row = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE calls SET status = 'active', answered_at = now(), callee_client = $3 \
         WHERE id = $1 AND callee_id = $2 AND status = 'ringing' RETURNING {CALL_COLS}"
    )))
    .bind(id)
    .bind(user.id)
    .bind(&b.client_id)
    .fetch_optional(&s.db)
    .await?;
    if let Some(row) = row {
        return Ok(Json(picked_up(&s, row, user.id).await?));
    }
    // The app asks again when the answer to its first try got lost.
    match load(&s, id, user.id).await? {
        c if c.status == "active"
            && c.callee_id == Some(user.id)
            && c.callee_client.as_ref() == Some(&b.client_id) =>
        {
            Ok(Json(view(&s, c).await?))
        }
        _ => Err(AppError::Conflict(
            "That call already ended or was answered".into(),
        )),
    }
}

/// Tells both sides that `callee` answered. The caller starts the connection; the callee's other
/// tabs stop ringing.
async fn picked_up(s: &AppState, row: CallRow, callee: Uuid) -> AppResult<CallView> {
    let who = people(&row);
    crate::push::stop_ringing(s, row.id, callee);
    let v = view(s, row).await?;
    hub::publish(
        s,
        &who,
        &json!({ "type": "call", "event": "accepted", "call": v }),
    )
    .await;
    Ok(v)
}

/// A side of the call saying it's still there.
async fn alive(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let ok = sqlx::query(
        "UPDATE calls SET alive_at = now() WHERE id = $1 AND status = 'active' AND (caller_id = $2 OR callee_id = $2)",
    )
    .bind(id)
    .bind(user.id)
    .execute(&s.db)
    .await?
    .rows_affected()
        == 1;
    Ok(Json(json!({ "active": ok })))
}

async fn decline(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let c = load(&s, id, user.id).await?;
    if c.callee_id != Some(user.id) {
        return Err(AppError::BadRequest(
            "Only the person being called can decline".into(),
        ));
    }
    finish(&s, id, Some(user.id), "declined", "declined").await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct RingTicket {
    ticket: String,
}

/// Declines from the phone's ringing screen while the app itself is closed. The one-time
/// ticket came with the ring (see `push::call`), so no sign-in is needed.
async fn decline_from_ring(
    State(s): State<AppState>,
    Json(b): Json<RingTicket>,
) -> AppResult<Json<Value>> {
    let (id, callee) = crate::push::take_decline_ticket(&s, &b.ticket)
        .await
        .ok_or_else(|| AppError::NotFound("That call is over".into()))?;
    finish(&s, id, Some(callee), "declined", "declined").await?;
    Ok(Json(json!({ "ok": true })))
}

async fn end(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    load(&s, id, user.id).await?;
    finish(&s, id, Some(user.id), "", "hung_up").await?;
    Ok(Json(json!({ "ok": true })))
}

/// Ends a call once, tells both sides and logs it in the chat. `status` is the final
/// status for a call still ringing; an answered call always ends as "ended".
async fn finish(
    s: &AppState,
    id: Uuid,
    by: Option<Uuid>,
    status: &str,
    reason: &str,
) -> AppResult<()> {
    let ringing_status = if status.is_empty() { "missed" } else { status };
    let row = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE calls SET status = CASE status WHEN 'ringing' THEN $2 ELSE 'ended' END, ended_at = now() \
         WHERE id = $1 AND (status = 'ringing' OR (status = 'active' AND $3)) \
         RETURNING {CALL_COLS}"
    )))
    .bind(id)
    .bind(ringing_status)
    // The ring timer and a decline only close calls nobody has answered yet.
    .bind(by.is_some() && status != "declined")
    .fetch_optional(&s.db)
    .await?;
    match row {
        Some(c) => tell_over(s, c, by, reason).await,
        None => Ok(()),
    }
}

/// Tells both sides that a call is over and logs it in the chat. `c` is the call as it was
/// closed: whoever closes it in the database calls this, so it happens once.
async fn tell_over(s: &AppState, c: CallRow, by: Option<Uuid>, reason: &str) -> AppResult<()> {
    let seconds = c
        .answered_at
        .map(|a| {
            (c.ended_at.unwrap_or_else(Utc::now) - a)
                .num_seconds()
                .max(0)
        })
        .unwrap_or(0);
    if let (None, Some(callee)) = (c.answered_at, c.callee_id) {
        crate::push::stop_ringing(s, c.id, callee);
    }
    hub::publish(
        s,
        &people(&c),
        &json!({
            "type": "call", "event": "ended", "call_id": c.id, "conversation_id": c.conversation_id,
            "status": c.status, "reason": reason, "by": by, "seconds": seconds,
        }),
    )
    .await;
    if let Some(caller) = c.caller_id {
        messages::call_log(
            s,
            c.conversation_id,
            caller,
            &json!({ "kind": c.kind, "status": c.status, "seconds": seconds, "call_id": c.id }),
        )
        .await?;
    }
    Ok(())
}

/// Takes someone out of every call at once, when they're suspended or banned or their account is
/// deleted. Their own app can't be relied on for that. A problem here never stops the decision.
pub async fn hang_up(s: &AppState, user: Uuid) {
    let res = async {
        end_all(s, user, None).await?;
        group_calls::take_out(s, user).await
    };
    if let Err(e) = res.await {
        tracing::warn!(user = %user, "hanging up for someone failed: {e}");
    }
}

/// Ends the one-to-one calls of `user`, or only those with `other`.
pub async fn end_all(s: &AppState, user: Uuid, other: Option<Uuid>) -> AppResult<()> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM calls WHERE status IN ('ringing', 'active') AND $1 IN (caller_id, callee_id) \
           AND ($2::uuid IS NULL OR $2 IN (caller_id, callee_id))",
    )
    .bind(user)
    .bind(other)
    .fetch_all(&s.db)
    .await?;
    for id in ids {
        finish(s, id, Some(user), "", "hung_up").await?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct Signal {
    /// The tab sending it; must be the one in the call.
    client_id: String,
    /// An offer, answer, ICE candidate or media change. Passed through untouched.
    data: Value,
}

/// Relays WebRTC signaling to the other side of the call.
async fn signal(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Signal>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("signal:{}", user.id), 2000, 3600).await?;
    let c = load(&s, id, user.id).await?;
    if c.status != "active" {
        return Err(AppError::Conflict("That call is over".into()));
    }
    let (mine, to_user, to_client) = if c.caller_id == Some(user.id) {
        (&c.caller_client, c.callee_id, c.callee_client.clone())
    } else {
        (
            c.callee_client.as_ref().unwrap_or(&c.caller_client),
            c.caller_id,
            Some(c.caller_client.clone()),
        )
    };
    if *mine != b.client_id {
        return Err(AppError::Forbidden("This call is on another device".into()));
    }
    if b.data.to_string().len() > MAX_SIGNAL {
        return Err(AppError::BadRequest("That's too big".into()));
    }
    if let Some(to) = to_user {
        hub::publish(
            &s,
            &[to],
            &json!({
                "type": "call", "event": "signal", "call_id": c.id,
                "to_client": to_client, "data": b.data,
            }),
        )
        .await;
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_login_matches_coturn_format() {
        let user = Uuid::nil();
        let (name, pass) = turn_login("secret", user, 1_000);
        assert_eq!(name, format!("{}:{}", 1_000 + TURN_TTL_SECS, user.simple()));
        // base64 of a 20-byte HMAC-SHA1.
        assert_eq!(B64.decode(&pass).unwrap().len(), 20);
        assert_ne!(turn_login("other", user, 1_000).1, pass);
    }

    #[test]
    fn client_ids_are_plain() {
        assert!(valid_client("tab-3f9a"));
        assert!(!valid_client(""));
        assert!(!valid_client("a b"));
        assert!(!valid_client(&"x".repeat(65)));
    }
}
