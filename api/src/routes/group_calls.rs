//! Voice and video calls in group chats.
//!
//! Everyone in the call connects to everyone else directly (a "mesh"), so there is no media
//! server that could listen in, and no server to pay for. The price is upload: each person
//! sends their picture once per other person, which is why a call holds `MAX_IN_CALL` people.
//!
//! The API keeps who is in the call. Every change sends the whole call to the group as an
//! `update` event with a rising `rev`, and apps make their connections match the newest one, so
//! a lost or late event does no harm. Offers and answers are sealed by the apps, as in `calls`.
use std::time::Duration;

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    error::{AppError, AppResult},
    hub,
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::{
        calls::{self, valid_client, CAN_TALK, MAX_SIGNAL, RING_SECS},
        messages,
    },
    state::AppState,
};

/// Most people in one call. With more, a normal home connection can't upload that many copies.
const MAX_IN_CALL: i64 = 6;
/// Bigger groups don't ring. They see the call in the chat and can join.
const RING_UP_TO: i64 = 12;
/// Someone whose app stopped checking in (every 30 seconds) has left.
const GONE_AFTER: &str = "interval '90 seconds'";
/// After a tab's live connection drops: when to ask whether it's still there, and how much
/// longer it has to answer.
const ASK_AFTER: Duration = Duration::from_secs(4);
const ANSWER_WITHIN: Duration = Duration::from_secs(4);

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/conversations/{id}/group-call", get(current).post(join))
        .route("/group-calls/active", get(active))
        .route("/group-calls/{id}/decline", post(decline))
        .route("/group-calls/{id}/leave", post(leave))
        .route("/group-calls/{id}/alive", post(alive))
        .route("/group-calls/{id}/state", post(set_state))
        .route("/group-calls/{id}/signal", post(signal))
}

#[derive(sqlx::FromRow)]
struct CallRow {
    id: Uuid,
    conversation_id: Uuid,
    started_by: Option<Uuid>,
    kind: String,
    rev: i64,
    created_at: DateTime<Utc>,
    ended_at: Option<DateTime<Utc>>,
}

const CALL_COLS: &str = "id, conversation_id, started_by, kind, rev, created_at, ended_at";

#[derive(sqlx::FromRow)]
struct PersonRow {
    user_id: Uuid,
    state: String,
    client_id: Option<String>,
    seq: Option<i64>,
    mic: bool,
    cam: bool,
}

#[derive(Serialize)]
struct Person {
    user: UserSummary,
    client_id: String,
    seq: i64,
    mic: bool,
    cam: bool,
}

#[derive(Serialize)]
struct CallView {
    id: Uuid,
    conversation_id: Uuid,
    /// The group's name, when it has one.
    title: Option<String>,
    kind: String,
    rev: i64,
    started_by: Option<Uuid>,
    created_at: DateTime<Utc>,
    ended_at: Option<DateTime<Utc>>,
    /// In the order they came in.
    people: Vec<Person>,
    /// People whose apps are ringing right now.
    ringing: Vec<UserSummary>,
    max_people: i64,
}

async fn view(db: &mut sqlx::PgConnection, c: CallRow) -> AppResult<CallView> {
    let rows = sqlx::query_as::<_, PersonRow>(
        "SELECT user_id, state, client_id, seq, mic, cam FROM group_call_people \
         WHERE call_id = $1 AND state IN ('joined', 'ringing') ORDER BY seq, user_id",
    )
    .bind(c.id)
    .fetch_all(&mut *db)
    .await?;
    let ids: Vec<Uuid> = rows.iter().map(|r| r.user_id).collect();
    let users = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM users u WHERE u.id = ANY($1)"
    )))
    .bind(&ids)
    .fetch_all(&mut *db)
    .await?;
    let title: Option<String> = sqlx::query_scalar("SELECT title FROM conversations WHERE id = $1")
        .bind(c.conversation_id)
        .fetch_one(&mut *db)
        .await?;
    let (mut people, mut ringing) = (vec![], vec![]);
    for r in rows {
        let Some(user) = users.iter().find(|u| u.id == r.user_id).cloned() else {
            continue;
        };
        if r.state == "ringing" {
            ringing.push(user);
        } else {
            people.push(Person {
                user,
                client_id: r.client_id.unwrap_or_default(),
                seq: r.seq.unwrap_or_default(),
                mic: r.mic,
                cam: r.cam,
            });
        }
    }
    Ok(CallView {
        id: c.id,
        conversation_id: c.conversation_id,
        title,
        kind: c.kind,
        rev: c.rev,
        started_by: c.started_by,
        created_at: c.created_at,
        ended_at: c.ended_at,
        people,
        ringing,
        max_people: MAX_IN_CALL,
    })
}

async fn check_member(s: &AppState, conv: Uuid, user: Uuid) -> AppResult<()> {
    let ok: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2)",
    )
    .bind(conv)
    .bind(user)
    .fetch_one(&s.db)
    .await?;
    if ok {
        Ok(())
    } else {
        Err(AppError::NotFound("That chat doesn't exist".into()))
    }
}

/// Locks a live call, so changes to it happen one after another. None when it's over.
async fn lock(db: &mut sqlx::PgConnection, id: Uuid) -> AppResult<Option<CallRow>> {
    Ok(sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_COLS} FROM group_calls WHERE id = $1 AND ended_at IS NULL FOR UPDATE"
    )))
    .bind(id)
    .fetch_optional(db)
    .await?)
}

/// Finishes a change: ends the call if nobody is left, saves, and tells the group.
/// The call must be locked by `tx`.
async fn save(
    s: &AppState,
    mut tx: sqlx::Transaction<'static, sqlx::Postgres>,
    id: Uuid,
) -> AppResult<CallView> {
    let c = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE group_calls SET rev = rev + 1, ended_at = CASE WHEN NOT EXISTS \
           (SELECT 1 FROM group_call_people WHERE call_id = $1 AND state = 'joined') THEN now() END \
         WHERE id = $1 RETURNING {CALL_COLS}"
    )))
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    let ended = c.ended_at.is_some();
    if ended {
        sqlx::query("UPDATE group_call_people SET state = 'left' WHERE call_id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    let v = view(&mut tx, c).await?;
    let members: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(v.conversation_id)
            .fetch_all(&mut *tx)
            .await?;
    let came: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM group_call_people WHERE call_id = $1 AND joined_at IS NOT NULL",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    hub::publish(
        s,
        &members,
        &json!({ "type": "group_call", "event": "update", "call": v }),
    )
    .await;
    if let (Some(end), Some(by)) = (v.ended_at, v.started_by) {
        messages::call_log(
            s,
            v.conversation_id,
            by,
            &json!({
                "kind": v.kind, "group": true, "people": came, "call_id": v.id,
                "status": if came > 1 { "ended" } else { "missed" },
                "seconds": (end - v.created_at).num_seconds().max(0),
            }),
        )
        .await?;
    }
    Ok(v)
}

/// Marks someone as no longer in (or no longer ringing for) a call. `client` limits it to one
/// tab, so an old tab closing doesn't take out the one the call moved to. `silent_since` limits it
/// to an app that hasn't checked in after that moment.
async fn remove(
    s: &AppState,
    id: Uuid,
    user: Uuid,
    client: Option<&str>,
    silent_since: Option<DateTime<Utc>>,
) -> AppResult<()> {
    let mut tx = s.db.begin().await?;
    if lock(&mut tx, id).await?.is_none() {
        return Ok(());
    }
    let changed = sqlx::query(
        "UPDATE group_call_people SET state = 'left' WHERE call_id = $1 AND user_id = $2 \
         AND state <> 'left' AND ($3::text IS NULL OR client_id = $3) \
         AND ($4::timestamptz IS NULL OR alive_at <= $4)",
    )
    .bind(id)
    .bind(user)
    .bind(client)
    .bind(silent_since)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if changed > 0 {
        save(s, tx, id).await?;
    }
    Ok(())
}

/// A tab's live connection dropped. A closing tab says goodbye, but not when it's busy at that
/// moment (browsers give it about half a second) or when it crashed, and then the others would
/// look at a frozen picture until `GONE_AFTER`. So ask the tab, and take it out if it's silent.
/// One that only lost its connection checks in on its own, or answers over its next connection.
pub fn connection_lost(s: AppState, user: Uuid, client: String) {
    tokio::spawn(async move {
        if let Err(e) = still_there(&s, user, &client).await {
            tracing::warn!("checking on someone in a group call failed: {e}");
        }
    });
}

async fn still_there(s: &AppState, user: Uuid, client: &str) -> AppResult<()> {
    // The database's clock, because that's the one `alive_at` goes by.
    let row: Option<(Uuid, DateTime<Utc>)> = sqlx::query_as(
        "SELECT call_id, clock_timestamp() FROM group_call_people \
         WHERE user_id = $1 AND client_id = $2 AND state = 'joined'",
    )
    .bind(user)
    .bind(client)
    .fetch_optional(&s.db)
    .await?;
    let Some((id, dropped)) = row else {
        return Ok(());
    };
    tokio::time::sleep(ASK_AFTER).await;
    hub::publish(
        s,
        &[user],
        &json!({ "type": "group_call", "event": "still_there", "call_id": id, "to_client": client }),
    )
    .await;
    tokio::time::sleep(ANSWER_WITHIN).await;
    remove(s, id, user, Some(client), Some(dropped)).await
}

/// Someone left the group or was removed from it: they're out of its call too.
pub async fn left_group(s: &AppState, conv: Uuid, user: Uuid) -> AppResult<()> {
    let live: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM group_calls WHERE conversation_id = $1 AND ended_at IS NULL",
    )
    .bind(conv)
    .fetch_optional(&s.db)
    .await?;
    let Some(id) = live else { return Ok(()) };
    remove(s, id, user, None, None).await?;
    // They no longer get the group's updates, so tell their app on its own.
    hub::publish(
        s,
        &[user],
        &json!({ "type": "group_call", "event": "removed", "call_id": id }),
    )
    .await;
    Ok(())
}

/// Someone can't be in calls any more: they're out of every one they're in or that rings for them.
pub async fn take_out(s: &AppState, user: Uuid) -> AppResult<()> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT p.call_id FROM group_call_people p JOIN group_calls c ON c.id = p.call_id AND c.ended_at IS NULL \
         WHERE p.user_id = $1 AND p.state <> 'left'",
    )
    .bind(user)
    .fetch_all(&s.db)
    .await?;
    for id in ids {
        // Told first: once they see themselves gone from the list, their app would join again.
        hub::publish(
            s,
            &[user],
            &json!({ "type": "group_call", "event": "removed", "call_id": id, "reason": "account" }),
        )
        .await;
        remove(s, id, user, None, None).await?;
    }
    Ok(())
}

async fn current(
    State(s): State<AppState>,
    user: AuthUser,
    Path(conv): Path<Uuid>,
) -> AppResult<Json<Value>> {
    check_member(&s, conv, user.id).await?;
    let mut db = s.db.acquire().await?;
    let row = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_COLS} FROM group_calls WHERE conversation_id = $1 AND ended_at IS NULL"
    )))
    .bind(conv)
    .fetch_optional(&mut *db)
    .await?;
    let call = match row {
        Some(r) => Some(view(&mut db, r).await?),
        None => None,
    };
    Ok(Json(json!({ "call": call })))
}

/// Calls that are ringing for you or that you're in, for an app that just opened.
async fn active(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let mut db = s.db.acquire().await?;
    let rows = sqlx::query_as::<_, CallRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {CALL_COLS} FROM group_calls WHERE ended_at IS NULL AND id IN \
           (SELECT call_id FROM group_call_people WHERE user_id = $1 AND state IN ('ringing', 'joined')) \
         ORDER BY created_at DESC"
    )))
    .bind(user.id)
    .fetch_all(&mut *db)
    .await?;
    let mut list = vec![];
    for r in rows {
        list.push(view(&mut db, r).await?);
    }
    Ok(Json(json!({ "calls": list })))
}

#[derive(Deserialize)]
struct Join {
    /// What to start when no call is going on. Ignored when joining one.
    kind: String,
    client_id: String,
    #[serde(default = "yes")]
    mic: bool,
    #[serde(default)]
    cam: bool,
}

fn yes() -> bool {
    true
}

/// Joins the group's call, or starts one. Joining from a second device moves you there.
async fn join(
    State(s): State<AppState>,
    user: AuthUser,
    Path(conv): Path<Uuid>,
    Json(b): Json<Join>,
) -> AppResult<Json<CallView>> {
    ratelimit::check(&s, &format!("call:{}", user.id), 60, 3600).await?;
    if !["audio", "video"].contains(&b.kind.as_str()) || !valid_client(&b.client_id) {
        return Err(AppError::BadRequest("Pick a voice or video call".into()));
    }
    check_member(&s, conv, user.id).await?;
    calls::close_stale(&s).await?;
    let mut tx = s.db.begin().await?;
    // Two people pressing Call at once end up in the same call: the second waits here.
    let is_group: bool =
        sqlx::query_scalar("SELECT is_group FROM conversations WHERE id = $1 FOR NO KEY UPDATE")
            .bind(conv)
            .fetch_one(&mut *tx)
            .await?;
    if !is_group {
        return Err(AppError::BadRequest("This isn't a group chat".into()));
    }
    let live: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM group_calls WHERE conversation_id = $1 AND ended_at IS NULL FOR UPDATE",
    )
    .bind(conv)
    .fetch_optional(&mut *tx)
    .await?;
    calls::lock_people(&mut tx, &[user.id]).await?;
    if calls::in_call(&mut tx, user.id, live).await? {
        return Err(AppError::Conflict("You're already in a call".into()));
    }
    let id = match live {
        Some(id) => {
            let others: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM group_call_people WHERE call_id = $1 AND state = 'joined' AND user_id <> $2",
            )
            .bind(id)
            .bind(user.id)
            .fetch_one(&mut *tx)
            .await?;
            if others >= MAX_IN_CALL {
                return Err(AppError::Conflict(format!(
                    "This call is full. It holds {MAX_IN_CALL} people"
                )));
            }
            id
        }
        None => {
            let id = Uuid::now_v7();
            sqlx::query(
                "INSERT INTO group_calls (id, conversation_id, started_by, kind) VALUES ($1, $2, $3, $4)",
            )
            .bind(id)
            .bind(conv)
            .bind(user.id)
            .bind(&b.kind)
            .execute(&mut *tx)
            .await?;
            id
        }
    };
    // Signals go to whoever has the tab's id, and everyone in the call can see those.
    let taken: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM group_call_people WHERE call_id = $1 AND client_id = $2 AND state = 'joined' AND user_id <> $3)",
    )
    .bind(id)
    .bind(&b.client_id)
    .bind(user.id)
    .fetch_one(&mut *tx)
    .await?;
    if taken {
        return Err(AppError::Conflict("Reload the page and join again".into()));
    }
    sqlx::query(
        "INSERT INTO group_call_people (call_id, user_id, state, client_id, seq, mic, cam, joined_at, alive_at) \
         VALUES ($1, $2, 'joined', $3, nextval('group_call_seq'), $4, $5, now(), now()) \
         ON CONFLICT (call_id, user_id) DO UPDATE SET state = 'joined', client_id = excluded.client_id, \
           seq = excluded.seq, mic = excluded.mic, cam = excluded.cam, alive_at = now(), \
           joined_at = coalesce(group_call_people.joined_at, now())",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.client_id)
    .bind(b.mic)
    .bind(b.cam)
    .execute(&mut *tx)
    .await?;
    let ring = if live.is_none() {
        ring(&mut tx, id, conv, user.id).await?
    } else {
        vec![]
    };
    let v = save(&s, tx, id).await?;
    if !ring.is_empty() {
        crate::push::group_call(&s, id, conv, user.id, ring, v.kind == "video");
        let s = s.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(RING_SECS)).await;
            if let Err(e) = stop_ringing(&s, id).await {
                tracing::warn!("stopping a group call's ringing failed: {e}");
            }
        });
    }
    Ok(Json(v))
}

/// Rings the rest of a small group: not people who muted it, who don't take calls from `starter`, who are in another call, who can't
/// talk now (see `CAN_TALK`), or where one of the two blocked the other.
async fn ring(
    db: &mut sqlx::PgConnection,
    id: Uuid,
    conv: Uuid,
    starter: Uuid,
) -> AppResult<Vec<Uuid>> {
    let members: i64 =
        sqlx::query_scalar("SELECT count(*) FROM conversation_members WHERE conversation_id = $1")
            .bind(conv)
            .fetch_one(&mut *db)
            .await?;
    if members > RING_UP_TO {
        return Ok(vec![]);
    }
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "INSERT INTO group_call_people (call_id, user_id, state) \
         SELECT $1, cm.user_id, 'ringing' FROM conversation_members cm \
         JOIN users u ON u.id = cm.user_id AND {CAN_TALK} \
         WHERE cm.conversation_id = $2 AND cm.user_id <> $3 AND NOT is_muted(cm) \
           AND NOT is_blocked($3, cm.user_id) AND {} \
           AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.status IN ('ringing', 'active') \
                           AND cm.user_id IN (c.caller_id, c.callee_id)) \
           AND NOT EXISTS (SELECT 1 FROM group_call_people p WHERE p.user_id = cm.user_id AND p.state = 'joined') \
         RETURNING user_id",
        calls::takes_calls_from("$3")
    )))
    .bind(id)
    .bind(conv)
    .bind(starter)
    .fetch_all(db)
    .await?)
}

async fn stop_ringing(s: &AppState, id: Uuid) -> AppResult<()> {
    let mut tx = s.db.begin().await?;
    if lock(&mut tx, id).await?.is_none() {
        return Ok(());
    }
    let changed = sqlx::query(
        "UPDATE group_call_people SET state = 'left' WHERE call_id = $1 AND state = 'ringing'",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if changed > 0 {
        save(s, tx, id).await?;
    }
    Ok(())
}

async fn decline(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let mut tx = s.db.begin().await?;
    if lock(&mut tx, id).await?.is_some() {
        let changed = sqlx::query(
            "UPDATE group_call_people SET state = 'left' WHERE call_id = $1 AND user_id = $2 AND state = 'ringing'",
        )
        .bind(id)
        .bind(user.id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if changed > 0 {
            save(&s, tx, id).await?;
        }
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct Client {
    client_id: String,
}

async fn leave(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Client>,
) -> AppResult<Json<Value>> {
    remove(&s, id, user.id, Some(&b.client_id), None).await?;
    Ok(Json(json!({ "ok": true })))
}

/// "Still here", every 30 seconds. `in_call: false` means the call went on without you, such as
/// after a laptop slept: join again.
async fn alive(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Client>,
) -> AppResult<Json<Value>> {
    let here = sqlx::query(
        "UPDATE group_call_people SET alive_at = now() \
         WHERE call_id = $1 AND user_id = $2 AND client_id = $3 AND state = 'joined'",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.client_id)
    .execute(&s.db)
    .await?
    .rows_affected()
        == 1;
    Ok(Json(json!({ "in_call": here })))
}

#[derive(Deserialize)]
struct MediaState {
    client_id: String,
    mic: bool,
    cam: bool,
}

/// Microphone and camera on or off, so the others see it.
async fn set_state(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<MediaState>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("call-state:{}", user.id), 600, 3600).await?;
    let mut tx = s.db.begin().await?;
    if lock(&mut tx, id).await?.is_none() {
        return Err(AppError::Conflict("That call is over".into()));
    }
    let changed = sqlx::query(
        "UPDATE group_call_people SET mic = $4, cam = $5 \
         WHERE call_id = $1 AND user_id = $2 AND client_id = $3 AND state = 'joined' AND (mic, cam) <> ($4, $5)",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.client_id)
    .bind(b.mic)
    .bind(b.cam)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if changed > 0 {
        save(&s, tx, id).await?;
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct Signal {
    client_id: String,
    /// The tab it's for.
    to: String,
    data: Value,
}

/// Relays WebRTC signaling between two people in the same call.
async fn signal(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Signal>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("group-signal:{}", user.id), 6000, 3600).await?;
    if b.data.to_string().len() > MAX_SIGNAL {
        return Err(AppError::BadRequest("That's too big".into()));
    }
    let to: Option<Uuid> = sqlx::query_scalar(
        "SELECT them.user_id FROM group_call_people me \
         JOIN group_call_people them ON them.call_id = me.call_id AND them.state = 'joined' AND them.client_id = $4 \
         WHERE me.call_id = $1 AND me.user_id = $2 AND me.client_id = $3 AND me.state = 'joined'",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.client_id)
    .bind(&b.to)
    .fetch_optional(&s.db)
    .await?;
    let to = to.ok_or_else(|| AppError::Conflict("They aren't in this call".into()))?;
    hub::publish(
        &s,
        &[to],
        &json!({
            "type": "group_call", "event": "signal", "call_id": id, "from": user.id,
            "from_client": b.client_id, "to_client": b.to, "data": b.data,
        }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// Takes people out whose app went away without saying so (a crash, a dead battery), and stops
/// rings that outlived a restart of the API, in one-to-one calls too. Safe to run on several
/// instances at once.
pub fn spawn_sweeper(s: AppState) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(30));
        loop {
            tick.tick().await;
            if let Err(e) = sweep(&s).await {
                tracing::warn!("tidying group calls failed: {e}");
            }
            if let Err(e) = calls::close_stale(&s).await {
                tracing::warn!("tidying calls failed: {e}");
            }
        }
    });
}

async fn sweep(s: &AppState) -> AppResult<()> {
    let live: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT id FROM group_calls c WHERE ended_at IS NULL AND ( \
           EXISTS (SELECT 1 FROM group_call_people p WHERE p.call_id = c.id AND p.state = 'joined' \
                   AND p.alive_at < now() - {GONE_AFTER}) \
           OR NOT EXISTS (SELECT 1 FROM group_call_people p WHERE p.call_id = c.id AND p.state = 'joined') \
           OR (created_at < now() - {GONE_AFTER} AND EXISTS \
               (SELECT 1 FROM group_call_people p WHERE p.call_id = c.id AND p.state = 'ringing')))"
    )))
    .fetch_all(&s.db)
    .await?;
    for id in live {
        let mut tx = s.db.begin().await?;
        let Some(c) = lock(&mut tx, id).await? else {
            continue;
        };
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE group_call_people SET state = 'left' WHERE call_id = $1 AND ( \
               (state = 'joined' AND alive_at < now() - {GONE_AFTER}) \
               OR (state = 'ringing' AND $2 < now() - {GONE_AFTER}))"
        )))
        .bind(id)
        .bind(c.created_at)
        .execute(&mut *tx)
        .await?;
        save(s, tx, id).await?;
    }
    Ok(())
}
