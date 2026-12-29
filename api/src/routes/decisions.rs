//! What moderators decided about someone: content taken down, warnings, suspensions and bans.
//! The person sees each decision with its reason and can appeal it once. Moderators are never
//! named to them.
use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use chrono::{DateTime, Duration, Utc};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use uuid::Uuid;

use crate::{
    auth::{AuthUser, ClientInfo, ModUser},
    error::{AppError, AppResult},
    hub,
    lang::{self, Lang},
    mailer::{self, Template},
    ratelimit,
    routes::{admin, calls, comments},
    state::AppState,
};

/// How long after a decision it can be appealed.
const APPEAL_DAYS: i64 = 180;
/// Emails wait this long, so a decision that is undone right away doesn't reach anyone's inbox.
const EMAIL_AFTER_SECS: i64 = 60;
const PAGE: i64 = 30;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me/decisions", get(mine))
        .route("/me/decisions/seen", post(seen))
        .route("/me/decisions/{id}/appeal", post(appeal_mine))
        .route("/appeals/{key}", get(by_key).post(appeal_by_key))
        .route("/admin/appeals", get(appeals))
        .route("/admin/appeals/{id}", post(answer))
}

/// A decision about to be made.
pub struct New<'a> {
    pub user: Uuid,
    /// "removal", "adults_only", "warning", "suspension" or "ban".
    pub kind: &'a str,
    pub reason: &'a str,
    pub message: &'a str,
    pub target: Option<(&'a str, Uuid)>,
    /// Whether the content was visible until now.
    pub was_live: bool,
    pub days: Option<i64>,
    pub by: Uuid,
}

/// A post or comment a moderator deleted with its own menu, where nobody asks for a reason.
pub fn removal(author: Uuid, target_type: &str, id: Uuid, by: Uuid) -> New<'_> {
    New {
        user: author,
        kind: "removal",
        reason: "other",
        message: "",
        target: Some((target_type, id)),
        was_live: true,
        days: None,
        by,
    }
}

/// Saves a decision and tells the person. Taking the content down and banning are up to the
/// caller; a suspension starts here.
pub async fn record(s: &AppState, d: New<'_>) -> AppResult<()> {
    let (target_type, target_id) = d.target.unzip();
    let message: String = d.message.trim().chars().take(1000).collect();
    let until = d.days.map(|n| Utc::now() + Duration::days(n));
    sqlx::query(
        "INSERT INTO decisions (id, user_id, kind, target_type, target_id, restorable, reason, message, until, decided_by, excerpt) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, COALESCE(left(CASE $4 \
             WHEN 'post' THEN (SELECT concat_ws(E'\\n', NULLIF(title, ''), NULLIF(caption, '')) FROM posts WHERE id = $5) \
             WHEN 'comment' THEN (SELECT body FROM comments WHERE id = $5) \
             WHEN 'story' THEN (SELECT COALESCE(NULLIF(caption, ''), alt) FROM stories WHERE id = $5) \
             WHEN 'series' THEN (SELECT title FROM series WHERE id = $5) \
             WHEN 'message' THEN (SELECT body FROM messages WHERE id = $5 AND NOT encrypted) END, 300), ''))",
    )
    .bind(Uuid::now_v7())
    .bind(d.user)
    .bind(d.kind)
    .bind(target_type)
    .bind(target_id)
    // Messages are erased when they're taken down.
    .bind(d.was_live && target_type.is_some_and(|t| t != "message" && t != "user"))
    .bind(d.reason)
    .bind(message)
    .bind(until)
    .bind(d.by)
    .execute(&s.db)
    .await?;
    if d.kind == "suspension" {
        refresh_suspension(s, d.user).await?;
        calls::hang_up(s, d.user).await;
    }
    tell(s, d.user).await;
    Ok(())
}

async fn tell(s: &AppState, user: Uuid) {
    hub::publish(s, &[user], &json!({ "type": "decision" })).await;
}

/// For a decision reversed outside its appeal, by `$2`: someone waiting for an answer has it now,
/// so the appeal leaves the queue.
const ANSWERED: &str = "outcome = CASE WHEN appealed_at IS NOT NULL THEN COALESCE(outcome, 'reversed') END, \
     answered_by = CASE WHEN appealed_at IS NOT NULL AND outcome IS NULL THEN $2 ELSE answered_by END, \
     answered_at = CASE WHEN appealed_at IS NOT NULL AND outcome IS NULL THEN now() ELSE answered_at END";

/// SQL condition: a decision `take_back` can reverse, content included. Messages are erased when
/// they're removed, so those can't.
pub const UNDOABLE: &str =
    "reversed_at IS NULL AND (kind = 'adults_only' OR (kind = 'removal' AND restorable))";

/// SQL condition: decision `d` was made when the reports settled at `resolved_at` were.
pub fn made_with(d: &str, resolved_at: &str) -> String {
    format!("{d}.created_at BETWEEN {resolved_at} - interval '10 seconds' AND {resolved_at}")
}

/// Undoes "remove" or "adults only" on a report, for when it was a slip or someone changed their
/// mind: the content is as it was, and its author is told. Returns false when there is nothing it can undo.
pub async fn take_back(
    s: &AppState,
    by: Uuid,
    target_type: &str,
    id: Uuid,
    resolved_at: DateTime<Utc>,
) -> AppResult<bool> {
    let found: Option<(Uuid, String)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "UPDATE decisions SET reversed_at = now(), seen_at = NULL, restorable = false, {ANSWERED} \
         WHERE target_type = $1 AND target_id = $3 AND {UNDOABLE} AND {} RETURNING user_id, kind",
        made_with("decisions", "$4")
    )))
    .bind(target_type)
    .bind(by)
    .bind(id)
    .bind(resolved_at)
    .fetch_optional(&s.db)
    .await?;
    let Some((user, kind)) = found else {
        return Ok(false);
    };
    if kind == "adults_only" {
        for_everyone(s, id).await?;
    } else {
        show_again(s, target_type, id).await?;
    }
    tell(s, user).await;
    Ok(true)
}

/// Ends a moderator's "adults only" on a post. What its author chose stays.
async fn for_everyone(s: &AppState, post: Uuid) -> AppResult<()> {
    sqlx::query(
        "UPDATE posts SET adults_only = adults_only_by_author, adults_only_by_team = false WHERE id = $1",
    )
    .bind(post)
    .execute(&s.db)
    .await?;
    Ok(())
}

async fn refresh_suspension(s: &AppState, user: Uuid) -> AppResult<()> {
    sqlx::query(
        "UPDATE users SET suspended_until = (SELECT max(until) FROM decisions \
           WHERE user_id = $1 AND kind = 'suspension' AND reversed_at IS NULL AND until > now()) WHERE id = $1",
    )
    .bind(user)
    .execute(&s.db)
    .await?;
    Ok(())
}

/// Ends every suspension someone has. Returns whether there was one.
pub async fn lift_suspension(s: &AppState, user: Uuid, by: Uuid) -> AppResult<bool> {
    let n = sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE decisions SET reversed_at = now(), seen_at = NULL, {ANSWERED} \
         WHERE user_id = $1 AND kind = 'suspension' AND reversed_at IS NULL AND until > now()"
    )))
    .bind(user)
    .bind(by)
    .execute(&s.db)
    .await?
    .rows_affected();
    refresh_suspension(s, user).await?;
    tell(s, user).await;
    Ok(n > 0)
}

/// For when a ban is lifted outside an appeal.
pub async fn ban_lifted(s: &AppState, user: Uuid, by: Uuid) -> AppResult<()> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE decisions SET reversed_at = now(), seen_at = NULL, {ANSWERED} \
         WHERE user_id = $1 AND kind = 'ban' AND reversed_at IS NULL"
    )))
    .bind(user)
    .bind(by)
    .execute(&s.db)
    .await?;
    Ok(())
}

/// For when a post or comment is put back outside an appeal. A warning, suspension or ban
/// that came with it stands until someone lifts that too.
pub async fn put_back(s: &AppState, target_type: &str, id: Uuid, by: Uuid) -> AppResult<()> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE decisions SET reversed_at = now(), {ANSWERED} \
         WHERE target_type = $1 AND target_id = $3 AND restorable AND kind = 'removal'"
    )))
    .bind(target_type)
    .bind(by)
    .bind(id)
    .execute(&s.db)
    .await?;
    sqlx::query(
        "UPDATE decisions SET restorable = false WHERE target_type = $1 AND target_id = $2 AND restorable",
    )
    .bind(target_type)
    .bind(id)
    .execute(&s.db)
    .await?;
    // Taken down as AI and put back: it's been checked, so it isn't disputed any more.
    if target_type == "post" {
        sqlx::query(
            "UPDATE posts SET ai_status = 'cleared' WHERE id = $1 AND 'ai_generated' = \
               (SELECT reason FROM decisions WHERE target_type = 'post' AND target_id = $1 AND kind = 'removal' \
                ORDER BY created_at DESC LIMIT 1)",
        )
        .bind(id)
        .execute(&s.db)
        .await?;
    }
    Ok(())
}

// ---------- the person it's about ----------

#[derive(Serialize, sqlx::FromRow)]
struct Decision {
    id: Uuid,
    kind: String,
    target_type: Option<String>,
    reason: String,
    message: String,
    excerpt: String,
    until: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    seen: bool,
    reversed_at: Option<DateTime<Utc>>,
    appeal: Option<String>,
    appealed_at: Option<DateTime<Utc>>,
    outcome: Option<String>,
    answer: String,
    can_appeal: bool,
}

const COLUMNS: &str = "id, kind, target_type, reason, message, excerpt, until, created_at, seen_at IS NOT NULL AS seen, \
     reversed_at, appeal, appealed_at, outcome, answer, \
     (reversed_at IS NULL AND appealed_at IS NULL AND created_at > now() - make_interval(days => $2)) AS can_appeal";

async fn mine(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Vec<Decision>>> {
    let rows = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM decisions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100"
    )))
    .bind(user.id)
    .bind(APPEAL_DAYS as i32)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

async fn seen(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    sqlx::query("UPDATE decisions SET seen_at = now() WHERE user_id = $1 AND seen_at IS NULL")
        .bind(user.id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct Appeal {
    text: String,
}

async fn appeal(s: &AppState, id: Uuid, user: Option<Uuid>, text: &str) -> AppResult<Json<Value>> {
    let text = text.trim();
    if text.chars().count() < 10 || text.chars().count() > 2000 {
        return Err(AppError::BadRequest(
            "Say in 10 to 2,000 characters why this was a mistake".into(),
        ));
    }
    let n = sqlx::query(
        "UPDATE decisions SET appeal = $3, appealed_at = now() \
         WHERE id = $1 AND ($2::uuid IS NULL OR user_id = $2) AND appealed_at IS NULL AND reversed_at IS NULL \
           AND created_at > now() - make_interval(days => $4)",
    )
    .bind(id)
    .bind(user)
    .bind(text)
    .bind(APPEAL_DAYS as i32)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::Conflict("This can't be appealed any more".into()));
    }
    Ok(Json(json!({ "ok": true })))
}

async fn appeal_mine(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Appeal>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("appeal:{}", user.id), 20, 86400).await?;
    appeal(&s, id, Some(user.id), &b.text).await
}

fn mac(s: &AppState, id: Uuid) -> Hmac<Sha256> {
    let mut m = Hmac::<Sha256>::new_from_slice(s.config.jwt_secret.as_bytes())
        .expect("HMAC takes a key of any length");
    m.update(b"appeal:");
    m.update(id.as_bytes());
    m
}

/// Lets someone who can't sign in read and appeal this one decision.
fn key_for(s: &AppState, id: Uuid) -> String {
    let mut bytes = id.as_bytes().to_vec();
    bytes.extend_from_slice(&mac(s, id).finalize().into_bytes());
    B64.encode(bytes)
}

fn open_key(s: &AppState, key: &str) -> AppResult<Uuid> {
    let gone = || AppError::NotFound("That link doesn't work".into());
    let bytes = B64.decode(key).map_err(|_| gone())?;
    if bytes.len() != 48 {
        return Err(gone());
    }
    let (id, tag) = bytes.split_at(16);
    let id = Uuid::from_slice(id).map_err(|_| gone())?;
    mac(s, id).verify_slice(tag).map_err(|_| gone())?;
    Ok(id)
}

/// What a banned person gets when they sign in with the right password: a key to appeal with.
pub async fn ban_key(s: &AppState, user: Uuid) -> AppResult<Option<String>> {
    let id: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM decisions WHERE user_id = $1 AND kind = 'ban' AND reversed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .bind(user)
    .fetch_optional(&s.db)
    .await?;
    Ok(id.map(|id| key_for(s, id)))
}

async fn by_key(
    State(s): State<AppState>,
    client: ClientInfo,
    Path(key): Path<String>,
) -> AppResult<Json<Decision>> {
    ratelimit::check(&s, &format!("appealkey:{}", client.ip), 60, 3600).await?;
    let id = open_key(&s, &key)?;
    let d = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {COLUMNS} FROM decisions WHERE id = $1"
    )))
    .bind(id)
    .bind(APPEAL_DAYS as i32)
    .fetch_optional(&s.db)
    .await?;
    d.map(Json)
        .ok_or_else(|| AppError::NotFound("That link doesn't work".into()))
}

async fn appeal_by_key(
    State(s): State<AppState>,
    client: ClientInfo,
    Path(key): Path<String>,
    Json(b): Json<Appeal>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("appealkey:{}", client.ip), 60, 3600).await?;
    appeal(&s, open_key(&s, &key)?, None, &b.text).await
}

// ---------- the team ----------

#[derive(Deserialize)]
struct AppealQuery {
    /// Waiting for an answer unless this is "answered".
    #[serde(default)]
    status: String,
    #[serde(default)]
    offset: i64,
}

#[derive(Serialize, sqlx::FromRow)]
struct AppealRow {
    id: Uuid,
    kind: String,
    target_type: Option<String>,
    target_id: Option<Uuid>,
    reason: String,
    message: String,
    /// What they posted. For a message that's encrypted or was changed, what the reports showed of it.
    excerpt: String,
    preview_url: Option<String>,
    /// All its photos, videos and sounds, as in a report.
    files: Option<Value>,
    restorable: bool,
    until: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    username: String,
    avatar_url: Option<String>,
    decided_by: Option<String>,
    appeal: String,
    appealed_at: DateTime<Utc>,
    outcome: Option<String>,
    answer: String,
    answered_by: Option<String>,
    answered_at: Option<DateTime<Utc>>,
    /// Other decisions about them that still stand.
    others: i64,
}

async fn appeals(
    State(s): State<AppState>,
    ModUser(actor): ModUser,
    Query(q): Query<AppealQuery>,
) -> AppResult<Json<Vec<AppealRow>>> {
    let answered = q.status == "answered";
    let order = if answered {
        "d.answered_at DESC"
    } else {
        "d.appealed_at"
    };
    let rows = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT d.id, d.kind, d.target_type, d.target_id, d.reason, d.message, d.restorable, d.until, d.created_at, \
           COALESCE((SELECT string_agg(DISTINCT r.evidence->>'body', E'\\n\\n') FROM reports r WHERE d.target_type = 'message' \
             AND r.target_type = 'message' AND r.target_id = d.target_id AND r.proof = 'verified' AND r.evidence->>'body' <> ''), d.excerpt) AS excerpt, \
           CASE d.target_type \
             WHEN 'post' THEN (SELECT COALESCE(x.thumb_url, x.url) FROM post_media pm JOIN media x ON x.id = pm.media_id WHERE pm.post_id = d.target_id ORDER BY pm.position LIMIT 1) \
             WHEN 'story' THEN (SELECT COALESCE(x.thumb_url, x.url) FROM stories st JOIN media x ON x.id = st.media_id WHERE st.id = d.target_id) \
             WHEN 'comment' THEN (SELECT attachment_url FROM comments WHERE id = d.target_id AND attachment_type <> 'audio') END AS preview_url, \
           CASE WHEN d.target_type <> 'message' THEN reported_files(d.target_type, d.target_id) END AS files, \
           u.username::text AS username, u.avatar_url, by.username::text AS decided_by, d.appeal, d.appealed_at, d.outcome, d.answer, \
           an.username::text AS answered_by, d.answered_at, \
           (SELECT count(*) FROM decisions o WHERE o.user_id = d.user_id AND o.id <> d.id AND o.reversed_at IS NULL) AS others \
         FROM decisions d JOIN users u ON u.id = d.user_id \
         LEFT JOIN users by ON by.id = d.decided_by LEFT JOIN users an ON an.id = d.answered_by \
         WHERE d.appealed_at IS NOT NULL AND (d.outcome IS NOT NULL) = $1 \
           AND ($3::uuid IS NULL OR d.user_id <> $3) \
         ORDER BY {order}, d.id LIMIT {PAGE} OFFSET $2"
    )))
    .bind(answered)
    .bind(q.offset.max(0))
    .bind(admin::left_out(&actor))
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct Answer {
    /// "upheld" (it stands) or "reversed" (it was a mistake).
    outcome: String,
    /// What the person reads.
    #[serde(default)]
    answer: String,
}

async fn answer(
    State(s): State<AppState>,
    ModUser(actor): ModUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Answer>,
) -> AppResult<Json<Value>> {
    if b.outcome != "upheld" && b.outcome != "reversed" {
        return Err(AppError::BadRequest("Outcome is upheld or reversed".into()));
    }
    let answer: String = b.answer.trim().chars().take(1000).collect();
    type Found = (Uuid, String, Option<String>, Option<Uuid>, bool);
    // Claimed first, so two moderators can't answer the same appeal.
    let mut tx = s.db.begin().await?;
    let (user, kind, target_type, target_id, restorable): Found = sqlx::query_as(
        "UPDATE decisions SET outcome = $2, answer = $3, answered_by = $4, answered_at = now(), seen_at = NULL, \
           reversed_at = CASE WHEN $2 = 'reversed' THEN COALESCE(reversed_at, now()) ELSE reversed_at END \
         WHERE id = $1 AND appealed_at IS NOT NULL AND outcome IS NULL \
         RETURNING user_id, kind, target_type, target_id, restorable",
    )
    .bind(id)
    .bind(&b.outcome)
    .bind(&answer)
    .bind(actor.id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::Conflict("Another moderator already answered this appeal".into()))?;
    admin::not_about_self(&actor, Some(user))?;
    if kind == "ban" && actor.role != "admin" {
        return Err(AppError::Forbidden(
            "Only admins decide appeals against a ban".into(),
        ));
    }
    tx.commit().await?;
    if b.outcome == "reversed" {
        if let (true, Some(t), Some(target)) = (restorable, target_type.as_deref(), target_id) {
            show_again(&s, t, target).await?;
            put_back(&s, t, target, actor.id).await?;
        }
        match kind.as_str() {
            "suspension" => refresh_suspension(&s, user).await?,
            "adults_only" => {
                if let Some(post) = target_id {
                    for_everyone(&s, post).await?;
                }
            }
            "ban" => admin::unban(&s, actor.id, user, "Appeal").await?,
            _ => {}
        }
    }
    let action = format!("appeal_{}", b.outcome);
    admin::audit(&s, actor.id, &action, "user", user, &answer).await?;
    tell(&s, user).await;
    if kind == "ban" {
        if let Err(e) = email_answer(&s, id, user, b.outcome == "reversed", &answer).await {
            tracing::warn!("the answer to an appeal wasn't emailed: {e}");
        }
    }
    Ok(Json(json!({ "outcome": b.outcome })))
}

/// Puts content back that a decision took down.
async fn show_again(s: &AppState, target_type: &str, id: Uuid) -> AppResult<()> {
    match target_type {
        "post" => {
            sqlx::query("UPDATE posts SET status = 'active', removed_from = NULL, removed_by = NULL, removed_at = NULL WHERE id = $1 AND status = 'removed'")
                .bind(id)
                .execute(&s.db)
                .await?;
        }
        // One that has run out meanwhile stays hidden, except in the author's archive. One its
        // author had deleted stays deleted.
        "story" => {
            sqlx::query(
                "UPDATE stories SET status = 'active', removed_by = NULL, removed_at = NULL WHERE id = $1 AND status = 'removed' AND removed_by IS DISTINCT FROM author_id",
            )
            .bind(id)
            .execute(&s.db)
            .await?;
        }
        "comment" => comments::restore(s, id).await?,
        "series" => {
            sqlx::query("UPDATE series SET status = 'active' WHERE id = $1")
                .bind(id)
                .execute(&s.db)
                .await?;
        }
        _ => {}
    }
    Ok(())
}

// ---------- email ----------

fn why(l: Lang, reason: &str) -> &'static str {
    match reason {
        "spam" => l.tr("spam"),
        "nudity" => l.tr("nudity or sexual content"),
        "hate" => l.tr("hate speech or symbols"),
        "violence" => l.tr("violence or dangerous groups"),
        "harassment" => l.tr("bullying or harassment"),
        "false_information" => l.tr("false information"),
        "ai_generated" => l.tr("AI-generated content"),
        "scam" => l.tr("a scam or fraud"),
        "self_harm" => l.tr("content about suicide or self-harm"),
        "minor_safety" => l.tr("harm to a child or teenager"),
        _ => l.tr("breaking the rules"),
    }
}

/// What a moderator wrote stays in the language they wrote it in.
fn quoted(l: Lang, message: &str) -> String {
    l.fill("A moderator wrote: \"{message}\"", &[("message", message)])
}

fn template(
    l: Lang,
    kind: &str,
    reason: &str,
    message: &str,
    until: Option<DateTime<Utc>>,
) -> Template {
    let what = match until {
        Some(t) => l.fill(
            "Your Human account is suspended until {date} for {reason}. You can still sign in and read, but not post, comment or write to people.",
            &[("date", &l.date(t)), ("reason", why(l, reason))],
        ),
        None => l.fill(
            "Your Human account was banned for {reason}. You can't sign in any more.",
            &[("reason", why(l, reason))],
        ),
    };
    let intro = if message.is_empty() {
        what
    } else {
        format!("{what} {}", quoted(l, message))
    };
    Template {
        kind: "moderation",
        lang: l,
        subject: if kind == "ban" {
            l.tr("Your Human account was banned").into()
        } else {
            l.tr("Your Human account is suspended").into()
        },
        intro: intro.into(),
        button: l.tr("See details or appeal").into(),
        outro: l.tr("If you think this is a mistake, you can appeal once. A person on our team will read it.").into(),
    }
}

type Addressed = (Option<String>, String);

async fn address(s: &AppState, user: Uuid) -> AppResult<Option<(String, String)>> {
    let row: Option<Addressed> = sqlx::query_as(
        "SELECT CASE WHEN email_verified_at IS NOT NULL THEN email::text END, display_name FROM users WHERE id = $1",
    )
    .bind(user)
    .fetch_optional(&s.db)
    .await?;
    Ok(row.and_then(|(email, name)| Some((email?, name))))
}

fn link(s: &AppState, id: Uuid) -> String {
    format!(
        "{}/support/appeal?key={}",
        s.config.public_url,
        key_for(s, id)
    )
}

async fn email_answer(
    s: &AppState,
    id: Uuid,
    user: Uuid,
    reversed: bool,
    answer: &str,
) -> AppResult<()> {
    let Some((email, name)) = address(s, user).await? else {
        return Ok(());
    };
    let l = lang::of(s, user).await;
    let mut intro = if reversed {
        l.tr("We looked at your appeal and lifted the ban on your Human account. You can sign in again.")
    } else {
        l.tr("We looked at your appeal. The ban on your Human account stays.")
    }
    .to_string();
    if !answer.is_empty() {
        intro.push(' ');
        intro.push_str(&quoted(l, answer));
    }
    let mail = Template {
        kind: "moderation",
        lang: l,
        subject: l.tr("The answer to your appeal").into(),
        intro: intro.into(),
        button: l.tr("See the decision").into(),
        outro: l
            .tr("You get this email because you appealed a decision about your account.")
            .into(),
    };
    mailer::send(s, Some(user), &email, &name, &mail, &link(s, id)).await?;
    Ok(())
}

/// Emails people about suspensions and bans from a minute ago. Several API instances can run
/// this at once: each decision goes to one of them.
pub async fn send_emails(s: &AppState) -> AppResult<()> {
    type Due = (
        Uuid,
        Uuid,
        String,
        String,
        String,
        Option<DateTime<Utc>>,
        bool,
    );
    let due: Vec<Due> = sqlx::query_as(
        "UPDATE decisions SET emailed_at = now() WHERE id IN (SELECT id FROM decisions \
           WHERE emailed_at IS NULL AND created_at < now() - make_interval(secs => $1) \
           ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED) \
         RETURNING id, user_id, kind, reason, message, until, reversed_at IS NULL",
    )
    .bind(EMAIL_AFTER_SECS as f64)
    .fetch_all(&s.db)
    .await?;
    for (id, user, kind, reason, message, until, stands) in due {
        if !stands || !matches!(kind.as_str(), "suspension" | "ban") {
            continue;
        }
        let Some((email, name)) = address(s, user).await? else {
            continue;
        };
        let mail = template(lang::of(s, user).await, &kind, &reason, &message, until);
        if let Err(e) = mailer::send(s, Some(user), &email, &name, &mail, &link(s, id)).await {
            tracing::warn!("a moderation email wasn't sent: {e}");
        }
    }
    Ok(())
}
