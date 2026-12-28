//! Support tickets: people write to the team, the team replies, sets a status and a
//! priority, and the person is notified. People who can't sign in write as guests with an
//! email address and follow their ticket through a private link.
use axum::{
    extract::{Path, Query, State},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AdminUser, AuthUser, ClientInfo},
    error::{AppError, AppResult},
    hub,
    lang::Lang,
    mailer,
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::{admin::audit, media::owned_media},
    state::AppState,
    validate,
};

pub const CATEGORIES: &[&str] = &[
    "account", "login", "bug", "safety", "content", "appeal", "feedback", "other",
];
const STATUSES: &[&str] = &["open", "pending", "resolved", "closed"];
const PRIORITIES: &[&str] = &["low", "normal", "high", "urgent"];
const MAX_BODY: usize = 5000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/support/tickets", get(my_tickets).post(open_ticket))
        .route("/support/tickets/{id}", get(my_ticket))
        .route("/support/tickets/{id}/messages", post(my_reply))
        .route("/support/tickets/{id}/resolve", post(my_resolve))
        .route("/support/tickets/{id}/feedback", post(my_feedback))
        .route("/support/guest", post(guest_open))
        .route("/support/guest/{id}", get(guest_ticket))
        .route("/support/guest/{id}/messages", post(guest_reply))
        .route("/admin/support", get(admin_list))
        .route("/admin/support/stats", get(admin_stats))
        .route(
            "/admin/support/replies",
            get(saved_replies).post(add_saved_reply),
        )
        .route("/admin/support/replies/{id}", delete(delete_saved_reply))
        .route("/admin/support/{id}", get(admin_ticket).patch(admin_update))
        .route("/admin/support/{id}/messages", post(admin_reply))
}

// ---------------------------------------------------------------- shared

#[derive(Serialize, sqlx::FromRow)]
struct TicketRow {
    id: Uuid,
    number: i64,
    subject: String,
    category: String,
    status: String,
    priority: String,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    resolved_at: Option<DateTime<Utc>>,
    helpful: Option<bool>,
}

const TICKET_COLUMNS: &str = "t.id, t.number, t.subject, t.category, t.status, t.priority, \
     t.created_at, t.updated_at, t.resolved_at, t.helpful";

#[derive(Serialize, sqlx::FromRow)]
struct MessageRow {
    id: Uuid,
    body: String,
    from_staff: bool,
    internal: bool,
    created_at: DateTime<Utc>,
    media_url: Option<String>,
    media_width: Option<i32>,
    media_height: Option<i32>,
    /// Only filled in for the team's view: who wrote it.
    #[sqlx(default)]
    author: Option<String>,
}

fn clean_body(body: &str) -> AppResult<String> {
    let body = body.trim();
    if body.is_empty() {
        return Err(AppError::BadRequest("Write a message first".into()));
    }
    if body.chars().count() > MAX_BODY {
        return Err(AppError::BadRequest(format!(
            "Keep it under {MAX_BODY} characters"
        )));
    }
    Ok(body.to_string())
}

fn clean_subject(subject: &str) -> AppResult<String> {
    let subject = subject.split_whitespace().collect::<Vec<_>>().join(" ");
    let n = subject.chars().count();
    if !(3..=120).contains(&n) {
        return Err(AppError::BadRequest(
            "Give it a short title (3 to 120 characters)".into(),
        ));
    }
    Ok(subject)
}

fn check_category(c: &str) -> AppResult<()> {
    if CATEGORIES.contains(&c) {
        Ok(())
    } else {
        Err(AppError::BadRequest("Pick what it's about".into()))
    }
}

/// Checks an attachment belongs to the writer and is a photo.
async fn attachment(s: &AppState, owner: Uuid, media: Option<Uuid>) -> AppResult<Option<Uuid>> {
    let Some(id) = media else { return Ok(None) };
    let m = owned_media(s, owner, &[id]).await?;
    if m.first().map(|m| m.media_type.as_str()) != Some("image") {
        return Err(AppError::BadRequest(
            "Attach a screenshot or a photo".into(),
        ));
    }
    Ok(Some(id))
}

async fn insert_message(
    s: &AppState,
    ticket: Uuid,
    author: Option<Uuid>,
    from_staff: bool,
    internal: bool,
    body: &str,
    media: Option<Uuid>,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO support_messages (id, ticket_id, author_id, from_staff, internal, body, media_id) \
         VALUES ($1,$2,$3,$4,$5,$6,$7)",
    )
    .bind(Uuid::now_v7())
    .bind(ticket)
    .bind(author)
    .bind(from_staff)
    .bind(internal)
    .bind(body)
    .bind(media)
    .execute(&s.db)
    .await?;
    Ok(())
}

async fn messages(s: &AppState, ticket: Uuid, staff_view: bool) -> AppResult<Vec<MessageRow>> {
    let rows = sqlx::query_as::<_, MessageRow>(
        "SELECT sm.id, sm.body, sm.from_staff, sm.internal, sm.created_at, \
                m.url AS media_url, m.width AS media_width, m.height AS media_height, \
                CASE WHEN $2 THEN u.username::text END AS author \
         FROM support_messages sm \
         LEFT JOIN media m ON m.id = sm.media_id \
         LEFT JOIN users u ON u.id = sm.author_id \
         WHERE sm.ticket_id = $1 AND ($2 OR NOT sm.internal) \
         ORDER BY sm.created_at, sm.id",
    )
    .bind(ticket)
    .bind(staff_view)
    .fetch_all(&s.db)
    .await?;
    Ok(rows)
}

/// Everyone on the team, for live updates to the queue.
async fn admin_ids(s: &AppState) -> Vec<Uuid> {
    sqlx::query_scalar("SELECT id FROM users WHERE role = 'admin' AND status = 'active'")
        .fetch_all(&s.db)
        .await
        .unwrap_or_default()
}

async fn tell_team(s: &AppState, ticket: Uuid) {
    let ids = admin_ids(s).await;
    hub::publish(
        s,
        &ids,
        &json!({ "type": "support", "ticket": ticket, "staff": true }),
    )
    .await;
}

/// Lets the person know about a reply or a status change: in the app for members, by
/// email for guests. Never fails the request that caused it.
async fn tell_requester(s: &AppState, ticket: Uuid, admin: Uuid, kind: &str) {
    type Requester = (Option<Uuid>, Option<String>, String, i64, String);
    let row: Option<Requester> = sqlx::query_as(
        "SELECT user_id, guest_email::text, guest_name, number, guest_language FROM support_tickets WHERE id = $1",
    )
    .bind(ticket)
    .fetch_optional(&s.db)
    .await
    .unwrap_or(None);
    let Some((user, guest_email, guest_name, number, language)) = row else {
        return;
    };
    if let Some(user) = user {
        let res: Result<Option<bool>, _> = sqlx::query_scalar(
            "WITH ins AS (INSERT INTO notifications (id, user_id, actor_id, kind, ticket_id) \
               SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM users WHERE id = $2 AND status = 'active') \
               RETURNING user_id) \
             SELECT NOT is_quiet(u) FROM ins JOIN users u ON u.id = ins.user_id",
        )
        .bind(Uuid::now_v7())
        .bind(user)
        .bind(admin)
        .bind(kind)
        .bind(ticket)
        .fetch_optional(&s.db)
        .await;
        match res {
            Ok(Some(push)) => {
                let event = json!({
                    "type": "notification",
                    "kind": kind,
                    "push": push,
                    "url": format!("/support/{ticket}"),
                    "tag": format!("activity-support-{ticket}"),
                });
                hub::publish(s, &[user], &event).await;
                if push {
                    crate::push::support(s, user, ticket, kind);
                }
                hub::publish(s, &[user], &json!({ "type": "support", "ticket": ticket })).await;
            }
            Ok(None) => {}
            Err(e) => tracing::warn!("support notification not saved: {e}"),
        }
    } else if let Some(email) = guest_email {
        // A new key each time: the stored one is only a hash, so we can't put it back in a link.
        let key = mailer::new_token();
        let saved = sqlx::query("UPDATE support_tickets SET guest_key_hash = $2 WHERE id = $1")
            .bind(ticket)
            .bind(mailer::token_hash(&key))
            .execute(&s.db)
            .await;
        if let Err(e) = saved {
            tracing::warn!(ticket = number, "support email not sent: {e}");
            return;
        }
        let link = guest_link(s, ticket, &key);
        let mail = mailer::SUPPORT_REPLY.to(Lang::new(&language));
        if let Err(e) = mailer::send(s, None, &email, &guest_name, &mail, &link).await {
            tracing::warn!(ticket = number, "support email not sent: {e:?}");
        }
    }
}

fn guest_link(s: &AppState, ticket: Uuid, key: &str) -> String {
    format!("{}/support/guest/{ticket}?key={key}", s.config.public_url)
}

// ---------------------------------------------------------------- members

#[derive(Deserialize)]
struct NewTicket {
    subject: String,
    category: String,
    body: String,
    #[serde(default)]
    media_id: Option<Uuid>,
    #[serde(default)]
    context: String,
}

async fn open_ticket(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewTicket>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("ticket:{}", user.id), 10, 86400).await?;
    let subject = clean_subject(&b.subject)?;
    check_category(&b.category)?;
    let body = clean_body(&b.body)?;
    let media = attachment(&s, user.id, b.media_id).await?;
    let context: String = b.context.trim().chars().take(300).collect();
    // Safety reports and appeals jump the queue a little.
    let priority = if b.category == "safety" {
        "high"
    } else {
        "normal"
    };
    let id = Uuid::now_v7();
    let number: i64 = sqlx::query_scalar(
        "INSERT INTO support_tickets (id, user_id, subject, category, priority, context) \
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING number",
    )
    .bind(id)
    .bind(user.id)
    .bind(&subject)
    .bind(&b.category)
    .bind(priority)
    .bind(&context)
    .fetch_one(&s.db)
    .await?;
    insert_message(&s, id, Some(user.id), false, false, &body, media).await?;
    tell_team(&s, id).await;
    Ok(Json(json!({ "id": id, "number": number })))
}

async fn my_tickets(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    #[derive(Serialize, sqlx::FromRow)]
    struct Item {
        #[sqlx(flatten)]
        #[serde(flatten)]
        t: TicketRow,
        last_from_staff: Option<bool>,
        preview: Option<String>,
    }
    let rows = sqlx::query_as::<_, Item>(sqlx::AssertSqlSafe(format!(
        "SELECT {TICKET_COLUMNS}, last.from_staff AS last_from_staff, left(last.body, 140) AS preview \
         FROM support_tickets t \
         LEFT JOIN LATERAL (SELECT from_staff, body FROM support_messages \
                            WHERE ticket_id = t.id AND NOT internal ORDER BY created_at DESC, id DESC LIMIT 1) last ON true \
         WHERE t.user_id = $1 ORDER BY t.updated_at DESC LIMIT 100"
    )))
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({ "items": rows })))
}

async fn load_own(s: &AppState, user: Uuid, id: Uuid) -> AppResult<TicketRow> {
    sqlx::query_as::<_, TicketRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {TICKET_COLUMNS} FROM support_tickets t WHERE t.id = $1 AND t.user_id = $2"
    )))
    .bind(id)
    .bind(user)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That ticket doesn't exist".into()))
}

async fn my_ticket(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let t = load_own(&s, user.id, id).await?;
    let msgs = messages(&s, id, false).await?;
    Ok(Json(json!({ "ticket": t, "messages": msgs })))
}

#[derive(Deserialize)]
struct Reply {
    body: String,
    #[serde(default)]
    media_id: Option<Uuid>,
}

fn closed() -> AppError {
    AppError::BadRequest("This ticket is closed. Open a new one and mention its number".into())
}

/// The person answered: the ticket goes back to the team's queue.
async fn requester_replied(s: &AppState, id: Uuid) -> AppResult<()> {
    sqlx::query(
        "UPDATE support_tickets SET status = 'open', resolved_at = NULL, helpful = NULL, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .execute(&s.db)
    .await?;
    tell_team(s, id).await;
    Ok(())
}

async fn my_reply(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Reply>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("ticket-msg:{}", user.id), 60, 3600).await?;
    let t = load_own(&s, user.id, id).await?;
    if t.status == "closed" {
        return Err(closed());
    }
    let body = clean_body(&b.body)?;
    let media = attachment(&s, user.id, b.media_id).await?;
    insert_message(&s, id, Some(user.id), false, false, &body, media).await?;
    requester_replied(&s, id).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn my_resolve(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let t = load_own(&s, user.id, id).await?;
    if t.status == "open" || t.status == "pending" {
        sqlx::query(
            "UPDATE support_tickets SET status = 'resolved', resolved_at = now(), helpful = true, updated_at = now() WHERE id = $1",
        )
        .bind(id)
        .execute(&s.db)
        .await?;
        tell_team(&s, id).await;
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct Feedback {
    helpful: bool,
}

async fn my_feedback(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Feedback>,
) -> AppResult<Json<Value>> {
    let t = load_own(&s, user.id, id).await?;
    if t.status != "resolved" && t.status != "closed" {
        return Err(AppError::BadRequest(
            "You can rate a ticket once it's resolved".into(),
        ));
    }
    sqlx::query("UPDATE support_tickets SET helpful = $2 WHERE id = $1")
        .bind(id)
        .bind(b.helpful)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------- guests

#[derive(Deserialize)]
struct GuestTicket {
    email: String,
    #[serde(default)]
    name: String,
    subject: String,
    category: String,
    body: String,
}

async fn guest_open(
    State(s): State<AppState>,
    client: ClientInfo,
    Json(b): Json<GuestTicket>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("guest-ticket:{}", client.ip), 5, 86400).await?;
    let email = validate::email(&b.email)
        .map_err(|_| AppError::BadRequest("Enter the email address we should reply to".into()))?;
    ratelimit::check(&s, &format!("guest-ticket-mail:{email}"), 5, 86400).await?;
    let subject = clean_subject(&b.subject)?;
    check_category(&b.category)?;
    let body = clean_body(&b.body)?;
    let name: String = b.name.trim().chars().take(60).collect();
    let key = mailer::new_token();
    let id = Uuid::now_v7();
    let priority = if b.category == "safety" {
        "high"
    } else {
        "normal"
    };
    let number: i64 = sqlx::query_scalar(
        "INSERT INTO support_tickets (id, guest_email, guest_name, guest_key_hash, subject, category, priority, guest_language) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING number",
    )
    .bind(id)
    .bind(&email)
    .bind(&name)
    .bind(mailer::token_hash(&key))
    .bind(&subject)
    .bind(&b.category)
    .bind(priority)
    .bind(client.lang.code())
    .fetch_one(&s.db)
    .await?;
    insert_message(&s, id, None, false, false, &body, None).await?;
    let link = guest_link(&s, id, &key);
    let mail = mailer::SUPPORT_RECEIVED.to(client.lang);
    let dev_link = mailer::send(&s, None, &email, &name, &mail, &link).await?;
    tell_team(&s, id).await;
    Ok(Json(
        json!({ "id": id, "number": number, "dev_link": dev_link }),
    ))
}

#[derive(Deserialize)]
struct KeyQ {
    key: String,
}

async fn load_guest(s: &AppState, id: Uuid, key: &str) -> AppResult<TicketRow> {
    sqlx::query_as::<_, TicketRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {TICKET_COLUMNS} FROM support_tickets t \
         WHERE t.id = $1 AND t.guest_key_hash IS NOT NULL AND t.guest_key_hash = $2"
    )))
    .bind(id)
    .bind(mailer::token_hash(key))
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| {
        AppError::NotFound("This link has expired. Use the newest email we sent you".into())
    })
}

async fn guest_ticket(
    State(s): State<AppState>,
    Path(id): Path<Uuid>,
    Query(q): Query<KeyQ>,
) -> AppResult<Json<Value>> {
    let t = load_guest(&s, id, &q.key).await?;
    let msgs = messages(&s, id, false).await?;
    Ok(Json(json!({ "ticket": t, "messages": msgs })))
}

async fn guest_reply(
    State(s): State<AppState>,
    client: ClientInfo,
    Path(id): Path<Uuid>,
    Query(q): Query<KeyQ>,
    Json(b): Json<Reply>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("guest-msg:{}", client.ip), 30, 3600).await?;
    let t = load_guest(&s, id, &q.key).await?;
    if t.status == "closed" {
        return Err(closed());
    }
    let body = clean_body(&b.body)?;
    insert_message(&s, id, None, false, false, &body, None).await?;
    requester_replied(&s, id).await?;
    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------- the team

#[derive(Deserialize)]
struct ListQ {
    #[serde(default)]
    status: String,
    #[serde(default)]
    q: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    priority: String,
    /// "me", "none" or empty for everyone.
    #[serde(default)]
    assignee: String,
}

#[derive(Serialize, sqlx::FromRow)]
struct QueueRow {
    #[sqlx(flatten)]
    #[serde(flatten)]
    t: TicketRow,
    requester: Option<String>,
    requester_avatar: Option<String>,
    guest_email: Option<String>,
    assignee: Option<String>,
    messages: i64,
    last_from_staff: Option<bool>,
    last_at: Option<DateTime<Utc>>,
    preview: Option<String>,
}

async fn admin_list(
    State(s): State<AppState>,
    a: AdminUser,
    Query(q): Query<ListQ>,
) -> AppResult<Json<Value>> {
    // "active" is the default inbox: everything still in progress.
    let statuses: Vec<String> = match q.status.as_str() {
        "" | "active" => vec!["open".into(), "pending".into()],
        "all" => STATUSES.iter().map(|s| s.to_string()).collect(),
        s if STATUSES.contains(&s) => vec![s.into()],
        _ => return Err(AppError::BadRequest("Unknown status".into())),
    };
    let search = q.q.trim();
    // "#1042" or "1042" finds that ticket.
    let number: Option<i64> = search.trim_start_matches('#').parse().ok();
    let rows = sqlx::query_as::<_, QueueRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {TICKET_COLUMNS}, u.username::text AS requester, u.avatar_url AS requester_avatar, \
                t.guest_email::text AS guest_email, au.username::text AS assignee, \
                (SELECT count(*) FROM support_messages WHERE ticket_id = t.id AND NOT internal) AS messages, \
                last.from_staff AS last_from_staff, last.created_at AS last_at, left(last.body, 160) AS preview \
         FROM support_tickets t \
         LEFT JOIN users u ON u.id = t.user_id \
         LEFT JOIN users au ON au.id = t.assignee_id \
         LEFT JOIN LATERAL (SELECT from_staff, created_at, body FROM support_messages \
                            WHERE ticket_id = t.id AND NOT internal ORDER BY created_at DESC, id DESC LIMIT 1) last ON true \
         WHERE t.status = ANY($1) \
           AND ($2 = '' OR t.number = $3 OR t.subject ILIKE '%' || $2 || '%' OR u.username ILIKE $2 || '%' \
                OR t.guest_email::text ILIKE $2 || '%' OR u.email::text ILIKE $2 || '%') \
           AND ($4 = '' OR t.category = $4) \
           AND ($5 = '' OR t.priority = $5) \
           AND ($6 = '' OR ($6 = 'me' AND t.assignee_id = $7) OR ($6 = 'none' AND t.assignee_id IS NULL)) \
         ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, \
                  CASE t.status WHEN 'open' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, \
                  t.updated_at ASC \
         LIMIT 200"
    )))
    .bind(&statuses)
    .bind(search)
    .bind(number.unwrap_or(-1))
    .bind(&q.category)
    .bind(&q.priority)
    .bind(&q.assignee)
    .bind(a.0.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({ "items": rows })))
}

async fn admin_ticket(
    State(s): State<AppState>,
    _a: AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    #[derive(Serialize, sqlx::FromRow)]
    struct Detail {
        #[sqlx(flatten)]
        #[serde(flatten)]
        t: TicketRow,
        user_id: Option<Uuid>,
        guest_email: Option<String>,
        guest_name: String,
        context: String,
        assignee_id: Option<Uuid>,
        first_response_at: Option<DateTime<Utc>>,
    }
    let t = sqlx::query_as::<_, Detail>(sqlx::AssertSqlSafe(format!(
        "SELECT {TICKET_COLUMNS}, t.user_id, t.guest_email::text AS guest_email, t.guest_name, t.context, \
                t.assignee_id, t.first_response_at \
         FROM support_tickets t WHERE t.id = $1"
    )))
    .bind(id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That ticket doesn't exist".into()))?;

    // Who wrote in: their account, or the account a guest's email belongs to.
    #[derive(Serialize, sqlx::FromRow)]
    struct Requester {
        #[sqlx(flatten)]
        #[serde(flatten)]
        summary: UserSummary,
        email: Option<String>,
        email_verified: bool,
        status: String,
        created_at: DateTime<Utc>,
        posts: i64,
        open_reports: i64,
    }
    let requester = sqlx::query_as::<_, Requester>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS}, u.email::text AS email, u.email_verified_at IS NOT NULL AS email_verified, \
                u.status, u.created_at, \
                (SELECT count(*) FROM posts WHERE author_id = u.id AND status = 'active') AS posts, \
                (SELECT count(*) FROM reports r WHERE r.status = 'open' AND r.target_type = 'user' AND r.target_id = u.id) AS open_reports \
         FROM users u WHERE u.id = $1 OR ($1 IS NULL AND lower(u.email::text) = lower($2))"
    )))
    .bind(t.user_id)
    .bind(t.guest_email.as_deref().unwrap_or(""))
    .fetch_optional(&s.db)
    .await?;
    let earlier: Vec<(Uuid, i64, String, String)> = sqlx::query_as(
        "SELECT id, number, subject, status FROM support_tickets \
         WHERE id <> $1 AND ((user_id IS NOT NULL AND user_id = $2) OR (guest_email IS NOT NULL AND guest_email = $3::citext)) \
         ORDER BY created_at DESC LIMIT 10",
    )
    .bind(id)
    .bind(t.user_id.or(requester.as_ref().map(|r| r.summary.id)))
    .bind(t.guest_email.as_deref().unwrap_or(""))
    .fetch_all(&s.db)
    .await?;
    let msgs = messages(&s, id, true).await?;
    Ok(Json(json!({
        "ticket": t,
        "requester": requester,
        "other_tickets": earlier.into_iter().map(|(id, number, subject, status)| json!({ "id": id, "number": number, "subject": subject, "status": status })).collect::<Vec<_>>(),
        "messages": msgs,
    })))
}

#[derive(Deserialize)]
struct AdminReply {
    body: String,
    #[serde(default)]
    internal: bool,
    /// The status to leave the ticket in. Defaults to "pending" (waiting on the person).
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    media_id: Option<Uuid>,
}

async fn admin_reply(
    State(s): State<AppState>,
    a: AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<AdminReply>,
) -> AppResult<Json<Value>> {
    let body = clean_body(&b.body)?;
    let media = attachment(&s, a.0.id, b.media_id).await?;
    let current: String = sqlx::query_scalar("SELECT status FROM support_tickets WHERE id = $1")
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That ticket doesn't exist".into()))?;
    insert_message(&s, id, Some(a.0.id), true, b.internal, &body, media).await?;
    if b.internal {
        sqlx::query("UPDATE support_tickets SET updated_at = now() WHERE id = $1")
            .bind(id)
            .execute(&s.db)
            .await?;
        tell_team(&s, id).await;
        return Ok(Json(json!({ "ok": true, "status": current })));
    }
    let status = b.status.unwrap_or_else(|| "pending".into());
    if !STATUSES.contains(&status.as_str()) {
        return Err(AppError::BadRequest("Unknown status".into()));
    }
    // Whoever answers an unassigned ticket takes it.
    sqlx::query(
        "UPDATE support_tickets SET status = $2, updated_at = now(), \
                first_response_at = coalesce(first_response_at, now()), \
                assignee_id = coalesce(assignee_id, $3), \
                resolved_at = CASE WHEN $2 IN ('resolved', 'closed') THEN coalesce(resolved_at, now()) END \
         WHERE id = $1",
    )
    .bind(id)
    .bind(&status)
    .bind(a.0.id)
    .execute(&s.db)
    .await?;
    tell_requester(&s, id, a.0.id, "support_reply").await;
    tell_team(&s, id).await;
    Ok(Json(json!({ "ok": true, "status": status })))
}

#[derive(Deserialize)]
struct Update {
    status: Option<String>,
    priority: Option<String>,
    category: Option<String>,
    /// "me", "none" or a user id.
    assignee: Option<String>,
}

async fn admin_update(
    State(s): State<AppState>,
    a: AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Update>,
) -> AppResult<Json<Value>> {
    let current: String = sqlx::query_scalar("SELECT status FROM support_tickets WHERE id = $1")
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That ticket doesn't exist".into()))?;
    if let Some(p) = &b.priority {
        if !PRIORITIES.contains(&p.as_str()) {
            return Err(AppError::BadRequest("Unknown priority".into()));
        }
        sqlx::query("UPDATE support_tickets SET priority = $2 WHERE id = $1")
            .bind(id)
            .bind(p)
            .execute(&s.db)
            .await?;
    }
    if let Some(c) = &b.category {
        check_category(c)?;
        sqlx::query("UPDATE support_tickets SET category = $2 WHERE id = $1")
            .bind(id)
            .bind(c)
            .execute(&s.db)
            .await?;
    }
    if let Some(who) = &b.assignee {
        let assignee: Option<Uuid> = match who.as_str() {
            "me" => Some(a.0.id),
            "none" | "" => None,
            other => {
                let uid: Uuid = other
                    .parse()
                    .map_err(|_| AppError::BadRequest("Unknown teammate".into()))?;
                let is_admin: bool = sqlx::query_scalar(
                    "SELECT EXISTS (SELECT 1 FROM users WHERE id = $1 AND role = 'admin')",
                )
                .bind(uid)
                .fetch_one(&s.db)
                .await?;
                if !is_admin {
                    return Err(AppError::BadRequest("Tickets can only go to admins".into()));
                }
                Some(uid)
            }
        };
        sqlx::query("UPDATE support_tickets SET assignee_id = $2 WHERE id = $1")
            .bind(id)
            .bind(assignee)
            .execute(&s.db)
            .await?;
    }
    if let Some(st) = &b.status {
        if !STATUSES.contains(&st.as_str()) {
            return Err(AppError::BadRequest("Unknown status".into()));
        }
        if st != &current {
            sqlx::query(
                "UPDATE support_tickets SET status = $2, updated_at = now(), \
                        resolved_at = CASE WHEN $2 IN ('resolved', 'closed') THEN coalesce(resolved_at, now()) END \
                 WHERE id = $1",
            )
            .bind(id)
            .bind(st)
            .execute(&s.db)
            .await?;
            audit(&s, a.0.id, "ticket_status", "ticket", id, st).await?;
            // People hear when their ticket is solved or closed, not about internal shuffling.
            if st == "resolved" || st == "closed" {
                tell_requester(&s, id, a.0.id, "support_status").await;
            }
        }
    }
    tell_team(&s, id).await;
    Ok(Json(json!({ "ok": true })))
}

async fn admin_stats(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let counts: (i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE status = 'open'), \
                count(*) FILTER (WHERE status = 'pending'), \
                count(*) FILTER (WHERE status IN ('open', 'pending') AND priority IN ('high', 'urgent')), \
                count(*) FILTER (WHERE status = 'open' AND assignee_id IS NULL), \
                count(*) FILTER (WHERE resolved_at > now() - interval '7 days'), \
                count(*) FILTER (WHERE created_at > now() - interval '7 days') \
         FROM support_tickets",
    )
    .fetch_one(&s.db)
    .await?;
    // Over the last 30 days: how fast the first answer came, and how many said it helped.
    let speed: (Option<f64>, Option<f64>, i64, i64) = sqlx::query_as(
        "SELECT (percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM first_response_at - created_at)))::float8 / 3600, \
                (percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM first_response_at - created_at)))::float8 / 3600, \
                count(*) FILTER (WHERE helpful), count(*) FILTER (WHERE helpful IS NOT NULL) \
         FROM support_tickets WHERE created_at > now() - interval '30 days'",
    )
    .fetch_one(&s.db)
    .await?;
    let by_category: Vec<(String, i64)> = sqlx::query_as(
        "SELECT category, count(*) FROM support_tickets WHERE created_at > now() - interval '30 days' \
         GROUP BY category ORDER BY count(*) DESC",
    )
    .fetch_all(&s.db)
    .await?;
    let by_day: Vec<(String, i64)> = sqlx::query_as(
        "SELECT to_char(d, 'YYYY-MM-DD'), \
                (SELECT count(*) FROM support_tickets WHERE created_at >= d AND created_at < d + interval '1 day') \
         FROM generate_series(date_trunc('day', now()) - interval '13 days', date_trunc('day', now()), interval '1 day') d \
         ORDER BY d",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({
        "open": counts.0,
        "pending": counts.1,
        "high_priority": counts.2,
        "unassigned": counts.3,
        "resolved_7d": counts.4,
        "new_7d": counts.5,
        "median_first_response_hours": speed.0,
        "p90_first_response_hours": speed.1,
        "helpful": speed.2,
        "rated": speed.3,
        "by_category": by_category.into_iter().map(|(c, n)| json!({ "category": c, "count": n })).collect::<Vec<_>>(),
        "by_day": by_day.into_iter().map(|(d, n)| json!({ "day": d, "count": n })).collect::<Vec<_>>(),
    })))
}

#[derive(Serialize, sqlx::FromRow)]
struct SavedReply {
    id: Uuid,
    title: String,
    body: String,
}

async fn saved_replies(
    State(s): State<AppState>,
    _a: AdminUser,
) -> AppResult<Json<Vec<SavedReply>>> {
    let rows = sqlx::query_as::<_, SavedReply>(
        "SELECT id, title, body FROM support_saved_replies ORDER BY title",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct NewSavedReply {
    title: String,
    body: String,
}

async fn add_saved_reply(
    State(s): State<AppState>,
    a: AdminUser,
    Json(b): Json<NewSavedReply>,
) -> AppResult<Json<SavedReply>> {
    let title: String = b.title.trim().chars().take(80).collect();
    if title.is_empty() {
        return Err(AppError::BadRequest("Give the reply a name".into()));
    }
    let body = clean_body(&b.body)?;
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO support_saved_replies (id, title, body, created_by) VALUES ($1,$2,$3,$4)",
    )
    .bind(id)
    .bind(&title)
    .bind(&body)
    .bind(a.0.id)
    .execute(&s.db)
    .await?;
    Ok(Json(SavedReply { id, title, body }))
}

async fn delete_saved_reply(
    State(s): State<AppState>,
    _a: AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM support_saved_replies WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

/// Resolved tickets nobody came back to are closed after two weeks. Run by housekeeping.
pub async fn close_stale(s: &AppState) -> Result<u64, sqlx::Error> {
    Ok(sqlx::query(
        "UPDATE support_tickets SET status = 'closed' \
         WHERE status = 'resolved' AND resolved_at < now() - interval '14 days'",
    )
    .execute(&s.db)
    .await?
    .rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn subjects_are_tidied_and_bounded() {
        assert_eq!(clean_subject("  Can't   log in ").unwrap(), "Can't log in");
        assert!(clean_subject("hi").is_err());
        assert!(clean_subject(&"x".repeat(121)).is_err());
    }

    #[test]
    fn bodies_must_have_words() {
        assert!(clean_body("   ").is_err());
        assert_eq!(clean_body(" help \n").unwrap(), "help");
        assert!(clean_body(&"x".repeat(MAX_BODY + 1)).is_err());
    }

    #[test]
    fn categories_are_known() {
        assert!(check_category("bug").is_ok());
        assert!(check_category("billing").is_err());
    }
}
