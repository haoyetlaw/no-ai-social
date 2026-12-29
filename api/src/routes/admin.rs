//! Reporting (for everyone) and the admin dashboard API (admins only).
use axum::{
    extract::{Path, Query, State},
    routing::{get, patch, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    ads::AdView,
    auth::{AdminUser, AuthUser, ModUser},
    error::{AppError, AppResult},
    hub, media_links, ratelimit,
    routes::{calls, comments::remove_comment, decisions, human, messages},
    sealed_proof,
    state::AppState,
};

const REASONS: &[&str] = &[
    "spam",
    "nudity",
    "hate",
    "violence",
    "harassment",
    "false_information",
    "ai_generated",
    "scam",
    "self_harm",
    URGENT,
    "other",
];

/// Harm to a child or teenager. These reports come first in the queue.
const URGENT: &str = "minor_safety";
/// Accounts or reports one bulk action can cover.
const MAX_BULK: usize = 100;
const REPORTS_PAGE: i64 = 30;
/// The longest suspension, in days.
const MAX_SUSPENSION: i64 = 30;
/// Messages a report can bring along from just before the reported one.
const MAX_CONTEXT: usize = 5;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/reports", post(report))
        .route("/admin/stats", get(stats))
        .route("/admin/users", get(users))
        .route("/admin/users/bulk", post(bulk_users))
        .route("/admin/users/{id}", patch(update_user))
        .route("/admin/users/{id}/decide", post(decide_user))
        .route("/admin/reports", get(reports))
        .route("/admin/reports/bulk", post(bulk_reports))
        .route("/admin/reports/{id}/resolve", post(resolve))
        .route("/admin/posts/{id}/remove", post(remove_post))
        .route("/admin/actions", get(actions))
        .route("/admin/ads", get(list_ads).post(create_ad))
        .route("/admin/ads/{id}", patch(update_ad).delete(delete_ad))
}

#[derive(Deserialize)]
struct NewReport {
    target_type: String,
    target_id: Uuid,
    reason: String,
    #[serde(default)]
    details: String,
    /// A readable copy of an encrypted photo, video or voice message, uploaded by the reporter.
    media_id: Option<Uuid>,
    /// The key of the reported encrypted message, which proves what it says. It opens only that
    /// message (see sealed_proof.rs).
    message_key: Option<String>,
    /// The text of an encrypted message as the reporter saw it, for when there's no key to
    /// prove it with.
    #[serde(default)]
    shared_text: String,
    /// Messages just before the reported one, if the reporter chose to include them.
    #[serde(default)]
    context: Vec<Around>,
}

#[derive(Deserialize)]
struct Around {
    id: Uuid,
    /// Its key, if it's encrypted.
    message_key: Option<String>,
}

/// What a report shows of an encrypted message, and how far it can be trusted.
#[derive(Default)]
struct Evidence {
    content: Option<Value>,
    proof: Option<&'static str>,
    sealed_url: Option<String>,
}

async fn evidence_for(s: &AppState, b: &NewReport) -> AppResult<Evidence> {
    if b.target_type != "message" {
        return Ok(Evidence::default());
    }
    type Stored = (
        bool,
        Uuid,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        bool,
    );
    let m: Option<Stored> = sqlx::query_as(
        "SELECT encrypted, conversation_id, kind, attachment_url, sealed_nonce, sealed_body, edited_at IS NOT NULL FROM messages WHERE id = $1",
    )
    .bind(b.target_id)
    .fetch_optional(&s.db)
    .await?;
    let Some((true, chat, kind, url, nonce, sealed, edited)) = m else {
        return Ok(Evidence::default());
    };
    let text: String = b.shared_text.trim().chars().take(4000).collect();
    let told = (!text.is_empty()).then(|| json!({ "kind": kind, "body": text }));
    let (Some(key), Some(nonce), Some(sealed)) = (&b.message_key, nonce, sealed) else {
        // Nothing to check it against: an older message, or one that was just unsent.
        let proof = (told.is_some() || b.media_id.is_some()).then_some("unproven");
        return Ok(Evidence {
            content: told,
            proof,
            sealed_url: None,
        });
    };
    Ok(
        match sealed_proof::open(&nonce, &sealed, key, chat, &kind) {
            Some(inner) => Evidence {
                content: Some(sealed_proof::evidence(&inner)),
                proof: Some("verified"),
                sealed_url: url,
            },
            None => Evidence {
                content: told,
                // The sender may have changed it while this report was being written.
                proof: Some(if edited { "unproven" } else { "mismatch" }),
                sealed_url: None,
            },
        },
    )
}

/// The messages a reporter included, oldest first, as moderators see them: [{from, at, kind,
/// body}]. Encrypted ones only count when their key opens them, so everything here is genuine.
/// Files stay out: only that there was one.
async fn context_for(s: &AppState, b: &NewReport, reporter: Uuid) -> AppResult<Option<Value>> {
    if b.target_type != "message" || b.context.is_empty() {
        return Ok(None);
    }
    let ids: Vec<Uuid> = b.context.iter().take(MAX_CONTEXT).map(|c| c.id).collect();
    type Stored = (
        Uuid,
        Uuid,
        String,
        DateTime<Utc>,
        String,
        String,
        bool,
        Option<String>,
        Option<String>,
    );
    let rows: Vec<Stored> = sqlx::query_as(
        "SELECT m.id, m.conversation_id, u.username::text, m.created_at, m.kind, m.body, m.encrypted, m.sealed_nonce, m.sealed_body \
         FROM messages m JOIN messages t ON t.id = $1 AND t.conversation_id = m.conversation_id AND m.created_at <= t.created_at AND m.id <> t.id \
         JOIN conversation_members me ON me.conversation_id = m.conversation_id AND me.user_id = $3 \
         JOIN users u ON u.id = m.sender_id \
         WHERE m.id = ANY($2) AND m.deleted_at IS NULL AND m.kind NOT IN ('system', 'call') ORDER BY m.created_at, m.id",
    )
    .bind(b.target_id)
    .bind(&ids)
    .bind(reporter)
    .fetch_all(&s.db)
    .await?;
    let list: Vec<Value> = rows
        .into_iter()
        .filter_map(
            |(id, chat, from, at, kind, body, encrypted, nonce, sealed)| {
                let body = if encrypted {
                    let key = b
                        .context
                        .iter()
                        .find(|c| c.id == id)?
                        .message_key
                        .as_ref()?;
                    let inner = sealed_proof::open(&nonce?, &sealed?, key, chat, &kind)?;
                    inner["body"].as_str().unwrap_or("").to_string()
                } else {
                    body
                };
                let body: String = body.chars().take(2000).collect();
                Some(json!({ "from": from, "at": at, "kind": kind, "body": body }))
            },
        )
        .collect();
    Ok((!list.is_empty()).then(|| json!(list)))
}

async fn report(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewReport>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("report:{}", user.id), 50, 86400).await?;
    if !REASONS.contains(&b.reason.as_str()) {
        return Err(AppError::BadRequest("Pick a reason".into()));
    }
    let table = match b.target_type.as_str() {
        "post" => "posts",
        "comment" => "comments",
        "story" => "stories",
        "user" => "users",
        "message" => "messages",
        "series" => "series",
        _ => return Err(AppError::BadRequest("Unknown report type".into())),
    };
    // Only people in a chat can report its messages: a report shows the message to the team.
    // Nor is a post its author never published anyone's business, scheduled ones included.
    let mine = match table {
        "messages" => "conversation_id IN (SELECT conversation_id FROM conversation_members WHERE user_id = $2)",
        "posts" => "$2::uuid IS NOT NULL AND status <> 'draft' AND removed_from IS DISTINCT FROM 'draft'",
        _ => "$2::uuid IS NOT NULL",
    };
    let exists: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT EXISTS (SELECT 1 FROM {table} WHERE id = $1 AND {mine})"
    )))
    .bind(b.target_id)
    .bind(user.id)
    .fetch_one(&s.db)
    .await?;
    if !exists {
        return Err(AppError::NotFound("That doesn't exist anymore".into()));
    }
    let details: String = b.details.trim().chars().take(1000).collect();
    if let Some(media) = b.media_id {
        crate::routes::posts::owned_media(&s, user.id, &[media]).await?;
    }
    let evidence = evidence_for(&s, &b).await?;
    let context = context_for(&s, &b, user.id).await?;
    let owner = owner_of(&s, &b.target_type, b.target_id).await?;
    // Reporting the same thing again adds what was missing the first time.
    sqlx::query(
        "INSERT INTO reports (id, reporter_id, target_type, target_id, reason, details, media_id, evidence, proof, sealed_url, owner_id, context, said) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, left(reported_words($3, $4), 5000)) \
         ON CONFLICT (reporter_id, target_type, target_id) WHERE status = 'open' DO UPDATE SET \
           details = CASE WHEN reports.details = '' THEN EXCLUDED.details ELSE reports.details END, \
           media_id = COALESCE(reports.media_id, EXCLUDED.media_id), \
           evidence = CASE WHEN reports.proof = 'verified' THEN reports.evidence ELSE EXCLUDED.evidence END, \
           sealed_url = CASE WHEN reports.proof = 'verified' THEN reports.sealed_url ELSE EXCLUDED.sealed_url END, \
           proof = CASE WHEN reports.proof = 'verified' THEN reports.proof ELSE EXCLUDED.proof END, \
           context = COALESCE(reports.context, EXCLUDED.context)",
    )
    .bind(Uuid::now_v7())
    .bind(user.id)
    .bind(&b.target_type)
    .bind(b.target_id)
    .bind(&b.reason)
    .bind(&details)
    .bind(b.media_id)
    .bind(&evidence.content)
    .bind(evidence.proof)
    .bind(&evidence.sealed_url)
    .bind(owner)
    .bind(&context)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "reported": true })))
}

pub async fn audit(
    s: &AppState,
    admin: Uuid,
    action: &str,
    target_type: &str,
    target_id: Uuid,
    note: &str,
) -> AppResult<()> {
    sqlx::query("INSERT INTO admin_actions (id, admin_id, action, target_type, target_id, note) VALUES ($1,$2,$3,$4,$5,$6)")
        .bind(Uuid::now_v7())
        .bind(admin)
        .bind(action)
        .bind(target_type)
        .bind(target_id)
        .bind(note)
        .execute(&s.db)
        .await?;
    tracing::info!(admin = %admin, action, target_type, target_id = %target_id, "admin action");
    Ok(())
}

async fn stats(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let q = |sql: &'static str| sqlx::query_scalar::<_, i64>(sql).fetch_one(&s.db);
    let total_users = q("SELECT count(*) FROM users").await?;
    let banned = q("SELECT count(*) FROM users WHERE status = 'banned'").await?;
    let new_users_7d =
        q("SELECT count(*) FROM users WHERE created_at > now() - interval '7 days'").await?;
    let dau = q(
        "SELECT count(DISTINCT user_id) FROM sessions WHERE last_seen > now() - interval '1 day'",
    )
    .await?;
    let mau = q(
        "SELECT count(DISTINCT user_id) FROM sessions WHERE last_seen > now() - interval '30 days'",
    )
    .await?;
    let posts = q("SELECT count(*) FROM posts WHERE status = 'active'").await?;
    let posts_24h = q("SELECT count(*) FROM posts WHERE status = 'active' AND created_at > now() - interval '1 day'").await?;
    let stories_live =
        q("SELECT count(*) FROM stories WHERE status = 'active' AND expires_at > now()").await?;
    let messages_24h =
        q("SELECT count(*) FROM messages WHERE created_at > now() - interval '1 day'").await?;
    let open_reports =
        q("SELECT count(DISTINCT target_id) FROM reports WHERE status = 'open'").await?;
    let ad_impressions = q("SELECT COALESCE(sum(impressions), 0)::bigint FROM ads").await?;
    let ad_clicks = q("SELECT COALESCE(sum(clicks), 0)::bigint FROM ads").await?;
    let signups: Vec<(String, i64)> = sqlx::query_as(
        // One pass over the last two weeks (uses the created_at index), not one count per day.
        "SELECT to_char(d, 'YYYY-MM-DD'), COALESCE(c.n, 0) \
         FROM generate_series(current_date - 13, current_date, interval '1 day') d \
         LEFT JOIN (SELECT created_at::date AS day, count(*) AS n FROM users \
                    WHERE created_at >= current_date - 13 GROUP BY 1) c ON c.day = d::date \
         ORDER BY d",
    )
    .fetch_all(&s.db)
    .await?;
    let posts_by_day: Vec<(String, i64)> = sqlx::query_as(
        // One pass over the last two weeks (uses the created_at index), not one count per day.
        "SELECT to_char(d, 'YYYY-MM-DD'), COALESCE(c.n, 0) \
         FROM generate_series(current_date - 13, current_date, interval '1 day') d \
         LEFT JOIN (SELECT created_at::date AS day, count(*) AS n FROM posts \
                    WHERE created_at >= current_date - 13 GROUP BY 1) c ON c.day = d::date \
         ORDER BY d",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({
        "total_users": total_users, "banned_users": banned, "new_users_7d": new_users_7d,
        "daily_active": dau, "monthly_active": mau, "posts": posts, "posts_24h": posts_24h,
        "stories_live": stories_live, "messages_24h": messages_24h, "open_reports": open_reports,
        "ad_impressions": ad_impressions, "ad_clicks": ad_clicks,
        "live_connections": s.hub.connected_count().await,
        "signups_by_day": signups.into_iter().map(|(d, n)| json!({ "day": d, "count": n })).collect::<Vec<_>>(),
        "posts_by_day": posts_by_day.into_iter().map(|(d, n)| json!({ "day": d, "count": n })).collect::<Vec<_>>(),
    })))
}

#[derive(Serialize, sqlx::FromRow)]
struct AdminUserRow {
    id: Uuid,
    username: String,
    display_name: String,
    avatar_url: Option<String>,
    email: Option<String>,
    phone: Option<String>,
    role: String,
    status: String,
    is_private: bool,
    created_at: DateTime<Utc>,
    post_count: i64,
    report_count: i64,
    last_seen: Option<DateTime<Utc>>,
    vouched: bool,
    badges: Vec<String>,
    email_verified: bool,
    google_linked: bool,
    suspended_until: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
struct UserQuery {
    #[serde(default)]
    q: String,
    status: Option<String>,
    /// "admin", "moderator" or "user".
    role: Option<String>,
    /// "yes" or "no": only accounts whose email is (or isn't) verified.
    verified: Option<String>,
    #[serde(default)]
    offset: i64,
}

async fn users(
    State(s): State<AppState>,
    _a: AdminUser,
    Query(q): Query<UserQuery>,
) -> AppResult<Json<Vec<AdminUserRow>>> {
    let like = format!(
        "%{}%",
        q.q.trim()
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let rows = sqlx::query_as::<_, AdminUserRow>(
        "SELECT u.id, u.username::text AS username, u.display_name, u.avatar_url, u.email::text AS email, u.phone, u.role, u.status, \
           u.is_private, u.created_at, \
           (SELECT count(*) FROM posts p WHERE p.author_id = u.id AND p.status = 'active') AS post_count, \
           (SELECT count(*) FROM reports r WHERE r.target_type = 'user' AND r.target_id = u.id) AS report_count, \
           (SELECT max(last_seen) FROM sessions se WHERE se.user_id = u.id) AS last_seen, \
           (u.vouched_at IS NOT NULL) AS vouched, user_badges(u) AS badges, (u.email_verified_at IS NOT NULL) AS email_verified, \
           (u.google_sub IS NOT NULL) AS google_linked, CASE WHEN u.suspended_until > now() THEN u.suspended_until END AS suspended_until \
         FROM users u \
         WHERE (u.username::text ILIKE $1 OR u.display_name ILIKE $1 OR COALESCE(u.email::text, '') ILIKE $1 OR COALESCE(u.phone, '') ILIKE $1) \
           AND ($2::text IS NULL OR CASE WHEN $2 = 'suspended' THEN u.suspended_until > now() ELSE u.status = $2 END) \
           AND ($4::text IS NULL OR u.role = $4) \
           AND ($5::bool IS NULL OR (u.email IS NOT NULL AND (u.email_verified_at IS NOT NULL) = $5)) \
         ORDER BY u.created_at DESC LIMIT 50 OFFSET $3",
    )
    .bind(like)
    .bind(q.status.filter(|s| !s.is_empty()))
    .bind(q.offset.max(0))
    .bind(q.role.filter(|r| matches!(r.as_str(), "admin" | "moderator" | "user")))
    .bind(match q.verified.as_deref() {
        Some("yes") => Some(true),
        Some("no") => Some(false),
        _ => None,
    })
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct UpdateUser {
    status: Option<String>,
    role: Option<String>,
    #[serde(default)]
    note: String,
}

async fn update_user(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<UpdateUser>,
) -> AppResult<Json<Value>> {
    if let Some(st) = &b.status {
        let banned = match st.as_str() {
            "banned" => true,
            "active" => false,
            _ => return Err(AppError::BadRequest("Status is active or banned".into())),
        };
        // Both at once: the role goes first, so the ban is allowed.
        if banned && b.role.as_deref() == Some("user") {
            set_role(&s, admin.id, id, "user", &b.note).await?;
        }
        if banned {
            let ruling = Ruling {
                action: "ban".into(),
                note: b.note.clone(),
                ..Default::default()
            };
            rule_on_account(&s, &admin, id, &ruling).await?;
        } else {
            unban(&s, admin.id, id, &b.note).await?;
        }
        if banned && b.role.as_deref() == Some("user") {
            return Ok(Json(json!({ "ok": true })));
        }
    }
    if let Some(r) = &b.role {
        set_role(&s, admin.id, id, r, &b.note).await?;
    }
    Ok(Json(json!({ "ok": true })))
}

/// The role and status of someone an admin is about to change.
async fn target_account(s: &AppState, admin: Uuid, id: Uuid) -> AppResult<(String, String)> {
    if id == admin {
        return Err(AppError::BadRequest(
            "You can't change your own account here".into(),
        ));
    }
    sqlx::query_as("SELECT role, status FROM users WHERE id = $1")
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("No such user".into()))
}

/// What a moderator wants done, with what the person gets to read about it.
#[derive(Deserialize, Default)]
pub struct Ruling {
    action: String,
    /// For the audit log. Only the team sees it.
    #[serde(default)]
    note: String,
    /// The rule that was broken, one of REASONS.
    reason: Option<String>,
    /// Added to what the person is told.
    #[serde(default)]
    message: String,
    /// How long a suspension lasts.
    days: Option<i64>,
}

impl Ruling {
    fn check(&mut self) -> AppResult<()> {
        if self
            .reason
            .as_ref()
            .is_some_and(|r| !REASONS.contains(&r.as_str()))
        {
            return Err(AppError::BadRequest("Pick a reason".into()));
        }
        if self.action == "suspend" && !self.days.is_some_and(|d| (1..=MAX_SUSPENSION).contains(&d))
        {
            return Err(AppError::BadRequest(format!(
                "A suspension lasts 1 to {MAX_SUSPENSION} days"
            )));
        }
        self.note = self.note.trim().chars().take(500).collect();
        Ok(())
    }
}

/// Moderators don't decide about themselves: not on reports about them, nor on their own posts or
/// appeals. Admins can, because a site may have only one.
pub fn not_about_self(actor: &AuthUser, about: Option<Uuid>) -> AppResult<()> {
    if about == Some(actor.id) && actor.role != "admin" {
        return Err(AppError::Forbidden(
            "This is about you, so someone else on the team has to decide".into(),
        ));
    }
    Ok(())
}

/// Whose things to leave out of the lists someone on the team works through: a moderator's own,
/// which would also show them who reported them.
pub fn left_out(actor: &AuthUser) -> Option<Uuid> {
    (actor.role != "admin").then_some(actor.id)
}

/// Whether this person may warn, suspend or ban the account. Nobody can lock out someone on the
/// team in a single click: their role goes first, which only admins can do and which is logged.
async fn check_power(s: &AppState, actor: &AuthUser, id: Uuid, action: &str) -> AppResult<()> {
    if action == "ban" && actor.role != "admin" {
        return Err(AppError::Forbidden(
            "Only admins can ban. You can suspend them instead".into(),
        ));
    }
    let (role, status) = target_account(s, actor.id, id).await?;
    if role != "user" {
        return Err(AppError::BadRequest(
            "They're on the team. An admin has to remove their role first".into(),
        ));
    }
    if status == "banned" && action != "ban" {
        return Err(AppError::BadRequest("They're banned already".into()));
    }
    Ok(())
}

/// Bans someone. Returns false when they were banned already. Call `check_power` first.
async fn ban(s: &AppState, admin: Uuid, id: Uuid, note: &str) -> AppResult<bool> {
    let n = sqlx::query(
        "UPDATE users SET status = 'banned', updated_at = now() WHERE id = $1 AND status <> 'banned'",
    )
    .bind(id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Ok(false);
    }
    sqlx::query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL")
        .bind(id)
        .execute(&s.db)
        .await?;
    calls::hang_up(s, id).await;
    hub::close(s, id, hub::Ended::All).await;
    human::discount_flags(s, id).await?;
    human::refresh_vouchees(s, id).await?;
    audit(s, admin, "ban_user", "user", id, note).await?;
    Ok(true)
}

pub async fn unban(s: &AppState, admin: Uuid, id: Uuid, note: &str) -> AppResult<()> {
    target_account(s, admin, id).await?;
    let n = sqlx::query(
        "UPDATE users SET status = 'active', updated_at = now() WHERE id = $1 AND status = 'banned'",
    )
    .bind(id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n > 0 {
        decisions::ban_lifted(s, id, admin).await?;
        human::refresh_vouchees(s, id).await?;
        audit(s, admin, "unban_user", "user", id, note).await?;
    }
    Ok(())
}

/// Warns, suspends or bans someone without a report, or ends their suspension.
async fn rule_on_account(s: &AppState, actor: &AuthUser, id: Uuid, r: &Ruling) -> AppResult<()> {
    if r.action == "lift" {
        target_account(s, actor.id, id).await?;
        if !decisions::lift_suspension(s, id, actor.id).await? {
            return Err(AppError::BadRequest("They aren't suspended".into()));
        }
        return audit(s, actor.id, "lift_suspension", "user", id, &r.note).await;
    }
    check_power(s, actor, id, &r.action).await?;
    let kind = match r.action.as_str() {
        "warn" => "warning",
        "suspend" => "suspension",
        "ban" => "ban",
        _ => {
            return Err(AppError::BadRequest(
                "Action is warn, suspend, lift or ban".into(),
            ))
        }
    };
    if kind == "ban" && !ban(s, actor.id, id, &r.note).await? {
        return Ok(());
    }
    decisions::record(
        s,
        decisions::New {
            user: id,
            kind,
            reason: r.reason.as_deref().unwrap_or("other"),
            message: &r.message,
            target: None,
            was_live: false,
            days: r.days.filter(|_| kind == "suspension"),
            by: actor.id,
        },
    )
    .await?;
    if kind != "ban" {
        audit(
            s,
            actor.id,
            &format!("{}_user", r.action),
            "user",
            id,
            &r.note,
        )
        .await?;
    }
    Ok(())
}

async fn decide_user(
    State(s): State<AppState>,
    ModUser(actor): ModUser,
    Path(id): Path<Uuid>,
    Json(mut b): Json<Ruling>,
) -> AppResult<Json<Value>> {
    b.check()?;
    rule_on_account(&s, &actor, id, &b).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn set_role(s: &AppState, admin: Uuid, id: Uuid, role: &str, note: &str) -> AppResult<()> {
    if !matches!(role, "user" | "moderator" | "admin") {
        return Err(AppError::BadRequest(
            "Role is user, moderator or admin".into(),
        ));
    }
    let (_, status) = target_account(s, admin, id).await?;
    if role != "user" {
        let suspended: bool = sqlx::query_scalar(
            "SELECT COALESCE(suspended_until > now(), false) FROM users WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&s.db)
        .await?;
        if status != "active" || suspended {
            return Err(AppError::BadRequest(
                "Lift their ban or suspension before adding them to the team".into(),
            ));
        }
    }
    sqlx::query("UPDATE users SET role = $2, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(role)
        .execute(&s.db)
        .await?;
    audit(s, admin, &format!("set_role_{role}"), "user", id, note).await
}

#[derive(Deserialize)]
struct Bulk {
    ids: Vec<Uuid>,
    #[serde(flatten)]
    ruling: Ruling,
}

impl Bulk {
    fn check(&mut self, actions: &[&str]) -> AppResult<()> {
        if !actions.contains(&self.ruling.action.as_str()) {
            return Err(AppError::BadRequest(format!(
                "Action is one of: {}",
                actions.join(", ")
            )));
        }
        let mut seen = std::collections::HashSet::new();
        self.ids.retain(|id| seen.insert(*id));
        if self.ids.is_empty() || self.ids.len() > MAX_BULK {
            return Err(AppError::BadRequest(format!(
                "Pick between 1 and {MAX_BULK}"
            )));
        }
        self.ruling.check()
    }
}

/// The answer to a bulk action. Each item is on its own, so one that can't be done (banning
/// another admin, say) doesn't stop the rest.
#[derive(Default)]
struct Outcome {
    done: Vec<Uuid>,
    failed: Vec<Value>,
}

impl Outcome {
    fn add(&mut self, id: Uuid, res: AppResult<()>) {
        match res {
            Ok(()) => self.done.push(id),
            Err(e) => {
                let why = match &e {
                    AppError::Internal(inner) => {
                        tracing::error!("bulk action on {id} failed: {inner:?}");
                        "Something went wrong".to_string()
                    }
                    other => other.to_string(),
                };
                self.failed.push(json!({ "id": id, "error": why }));
            }
        }
    }

    fn answer(self) -> Json<Value> {
        Json(json!({ "done": self.done, "failed": self.failed }))
    }
}

/// Bans, unbans or signs out several accounts.
async fn bulk_users(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Json(mut b): Json<Bulk>,
) -> AppResult<Json<Value>> {
    b.check(&["ban", "unban", "logout"])?;
    let mut out = Outcome::default();
    for id in &b.ids {
        let res = match b.ruling.action.as_str() {
            "logout" => match target_account(&s, admin.id, *id).await {
                Ok(_) => sign_out(&s, admin.id, *id, &b.ruling.note)
                    .await
                    .map(|_| ()),
                Err(e) => Err(e),
            },
            "unban" => unban(&s, admin.id, *id, &b.ruling.note).await,
            _ => rule_on_account(&s, &admin, *id, &b.ruling).await,
        };
        out.add(*id, res);
    }
    Ok(out.answer())
}

/// Signs someone out everywhere. Returns how many sessions ended.
pub async fn sign_out(s: &AppState, admin: Uuid, id: Uuid, note: &str) -> AppResult<u64> {
    let n = sqlx::query(
        "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
    )
    .bind(id)
    .execute(&s.db)
    .await?
    .rows_affected();
    hub::close(s, id, hub::Ended::All).await;
    audit(s, admin, "force_logout", "user", id, note).await?;
    Ok(n)
}

/// Everything reported about one post, comment, story, message or account, as one row, however
/// many people reported it. `id` is the newest report; acting on it settles them all.
#[derive(Serialize, sqlx::FromRow)]
struct ReportRow {
    id: Uuid,
    target_type: String,
    target_id: Uuid,
    reason: String,
    details: String,
    status: String,
    created_at: DateTime<Utc>,
    first_at: DateTime<Utc>,
    reporter: Option<String>,
    /// How many people reported it.
    open_on_target: i64,
    /// The newest 20 of them: [{reporter, reason, details, created_at}].
    reports: Value,
    /// The words that were reported.
    preview: Option<String>,
    preview_url: Option<String>,
    /// When it was posted or sent.
    target_at: Option<DateTime<Utc>>,
    /// "live", "removed", or "banned" for accounts. None when it's gone for good.
    target_state: Option<String>,
    /// Who could see it, when that isn't everyone who can see the account: "close_friends" for a
    /// story, "hidden" for a comment only its writer still sees, "adults_only" for a post.
    audience: Option<String>,
    /// What it said when it was reported, or at first, if that has changed since.
    earlier: Vec<String>,
    /// All its photos, videos and sounds, in order: [{type, url, thumb_url}].
    files: Option<Value>,
    /// Whether the moderator can open its page: not when it's removed, nor on a private account.
    can_open: bool,
    /// Whether "undo" works on it.
    can_undo: bool,
    /// The post a comment is on.
    post_id: Option<Uuid>,
    /// What an encrypted message says, and how far that can be trusted (see migration 0100).
    evidence: Option<Value>,
    proof: Option<String>,
    /// Messages the reporter included from just before it: [{from, at, kind, body}].
    context: Option<Value>,
    /// The genuine encrypted file of a verified message. Its key is in `evidence`.
    evidence_file: Option<Value>,
    /// A copy of an encrypted attachment that the reporter uploaded, and its type.
    evidence_url: Option<String>,
    evidence_type: Option<String>,
    target_owner: Option<String>,
    /// About the owner: {id, avatar_url, created_at, status, suspended_until, role, actioned, warned},
    /// where `actioned` counts the other things of theirs that moderators already acted on.
    owner: Option<Value>,
    resolved_at: Option<DateTime<Utc>>,
    resolved_by: Option<String>,
    note: String,
}

#[derive(Deserialize)]
struct ReportQuery {
    status: Option<String>,
    /// post, comment, story, series, message or user.
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    reason: String,
    /// "most" reported first, or "oldest" first. Newest first otherwise.
    #[serde(default)]
    sort: String,
    #[serde(default)]
    offset: i64,
}

async fn reports(
    State(s): State<AppState>,
    ModUser(actor): ModUser,
    Query(q): Query<ReportQuery>,
) -> AppResult<Json<Vec<ReportRow>>> {
    let order = match q.sort.as_str() {
        "most" => "n DESC, latest DESC",
        "oldest" => "first_at, target_id",
        _ => "latest DESC, target_id",
    };
    let rows = sqlx::query_as::<_, ReportRow>(sqlx::AssertSqlSafe(format!(
        // Reports settled together share the same resolved_at, so they stay one row afterwards.
        "WITH g AS MATERIALIZED ( \
           SELECT row_number() OVER (ORDER BY urgent DESC, {order}) AS place, x.* FROM ( \
             SELECT target_type, target_id, resolved_at, bool_or(status = 'open' AND reason = '{URGENT}') AS urgent, count(*) AS n, max(created_at) AS latest, min(created_at) AS first_at \
             FROM reports WHERE status = COALESCE($1, 'open') AND ($2 = '' OR target_type = $2) \
               AND ($5::uuid IS NULL OR owner_id IS DISTINCT FROM $5) \
             GROUP BY target_type, target_id, resolved_at HAVING $3 = '' OR bool_or(reason = $3)) x \
           ORDER BY urgent DESC, {order} LIMIT {REPORTS_PAGE} OFFSET $4) \
         SELECT r.id, r.target_type, r.target_id, r.reason, r.details, r.status, r.created_at, g.first_at, \
           (SELECT username::text FROM users WHERE id = r.reporter_id) AS reporter, g.n AS open_on_target, \
           (SELECT jsonb_agg(jsonb_build_object('reporter', a.username, 'reason', a.reason, 'details', a.details, 'created_at', a.created_at)) \
              FROM (SELECT u.username::text, y.reason, y.details, y.created_at FROM reports y LEFT JOIN users u ON u.id = y.reporter_id \
                    WHERE y.target_type = g.target_type AND y.target_id = g.target_id AND y.status = r.status \
                      AND y.resolved_at IS NOT DISTINCT FROM g.resolved_at ORDER BY y.created_at DESC LIMIT 20) a) AS reports, \
           CASE r.target_type \
             WHEN 'message' THEN CASE WHEN m.encrypted THEN '[End-to-end encrypted: only what the reporter shared is shown]' ELSE left(m.body, 2000) END ELSE left(now.words, 5000) END AS preview, \
           CASE r.target_type \
             WHEN 'post' THEN (SELECT COALESCE(x.thumb_url, x.url) FROM post_media pm JOIN media x ON x.id = pm.media_id WHERE pm.post_id = p.id ORDER BY pm.position LIMIT 1) \
             WHEN 'story' THEN (SELECT COALESCE(thumb_url, url) FROM media WHERE id = st.media_id) \
             WHEN 'series' THEN (SELECT COALESCE(x.thumb_url, x.url) FROM series_posts sp JOIN posts v ON v.id = sp.post_id AND v.status = 'active' \
               JOIN post_media pm ON pm.post_id = v.id AND pm.position = 0 JOIN media x ON x.id = pm.media_id WHERE sp.series_id = se.id ORDER BY sp.position LIMIT 1) \
             WHEN 'comment' THEN CASE WHEN c.attachment_type <> 'audio' THEN c.attachment_url END \
             WHEN 'message' THEN CASE WHEN NOT m.encrypted AND m.kind <> 'voice' THEN COALESCE((SELECT COALESCE(thumb_url, url) FROM media WHERE id = m.media_id), m.attachment_url) END \
             WHEN 'user' THEN o.avatar_url END AS preview_url, \
           COALESCE(p.created_at, c.created_at, st.created_at, m.created_at, se.created_at, CASE WHEN r.target_type = 'user' THEN o.created_at END) AS target_at, \
           CASE WHEN r.target_type = 'user' THEN CASE WHEN o.status = 'banned' THEN 'banned' WHEN o.id IS NOT NULL THEN 'live' END \
             WHEN m.id IS NOT NULL THEN CASE WHEN m.deleted_at IS NULL THEN 'live' ELSE 'removed' END \
             WHEN st.id IS NOT NULL THEN CASE WHEN st.status = 'active' AND (st.expires_at > now() OR EXISTS (SELECT 1 FROM highlight_items h WHERE h.story_id = st.id)) THEN 'live' ELSE 'removed' END \
             WHEN COALESCE(p.status, c.status, se.status) = 'active' THEN 'live' \
             WHEN COALESCE(p.id, c.id, se.id) IS NOT NULL THEN 'removed' END AS target_state, \
           CASE WHEN st.close_friends THEN 'close_friends' WHEN c.hidden <> '' THEN 'hidden' WHEN p.adults_only THEN 'adults_only' END AS audience, \
           ARRAY(SELECT w FROM (SELECT DISTINCT y.said AS w FROM reports y WHERE y.target_type = g.target_type AND y.target_id = g.target_id AND y.status = r.status \
                   AND y.resolved_at IS NOT DISTINCT FROM g.resolved_at UNION SELECT c.first_body) x \
                 WHERE w <> '' AND now.words IS NOT NULL AND left(w, 5000) <> left(now.words, 5000) \
                 UNION SELECT y.evidence->>'body' FROM reports y WHERE r.target_type = 'message' AND y.target_type = 'message' AND y.target_id = g.target_id \
                   AND y.status = r.status AND y.resolved_at IS NOT DISTINCT FROM g.resolved_at AND y.proof = 'verified' \
                   AND y.evidence->>'body' NOT IN ('', COALESCE(e.evidence->>'body', '')) ORDER BY w LIMIT 5) AS earlier, \
           reported_files(r.target_type, r.target_id) AS files, \
           CASE r.target_type WHEN 'post' THEN p.status = 'active' AND can_see($6, p.author_id) \
             WHEN 'comment' THEN EXISTS (SELECT 1 FROM posts w WHERE w.id = c.post_id AND w.status = 'active' AND can_see($6, w.author_id)) \
             WHEN 'series' THEN se.status = 'active' AND can_see($6, se.author_id) ELSE true END IS TRUE AS can_open, \
           (r.status = 'actioned' AND EXISTS (SELECT 1 FROM decisions d WHERE d.target_type = r.target_type AND d.target_id = r.target_id \
             AND {UNDOABLE} AND {})) AS can_undo, \
           c.post_id, e.evidence, e.proof, \
           (SELECT y.context FROM reports y WHERE y.target_type = g.target_type AND y.target_id = g.target_id AND y.status = r.status \
              AND y.resolved_at IS NOT DISTINCT FROM g.resolved_at AND y.context IS NOT NULL ORDER BY y.created_at DESC LIMIT 1) AS context, \
           (SELECT jsonb_build_object('url', f.url) FROM sealed_files f WHERE f.url = e.sealed_url LIMIT 1) AS evidence_file, \
           copy.url AS evidence_url, copy.media_type AS evidence_type, o.username::text AS target_owner, \
           CASE WHEN o.id IS NOT NULL THEN jsonb_build_object('id', o.id, 'avatar_url', o.avatar_url, 'created_at', o.created_at, 'status', o.status, 'role', o.role, \
             'suspended_until', CASE WHEN o.suspended_until > now() THEN o.suspended_until END, \
             'warned', (SELECT count(*) FROM decisions w WHERE w.user_id = o.id AND w.kind IN ('warning', 'suspension') AND w.reversed_at IS NULL), \
             'actioned', (SELECT count(DISTINCT z.target_id) FROM reports z WHERE z.owner_id = o.id AND z.status = 'actioned' AND z.target_id <> r.target_id)) END AS owner, \
           r.resolved_at, (SELECT username::text FROM users WHERE id = r.resolved_by) AS resolved_by, r.note \
         FROM g \
         JOIN LATERAL (SELECT * FROM reports y WHERE y.target_type = g.target_type AND y.target_id = g.target_id AND y.status = COALESCE($1, 'open') \
             AND y.resolved_at IS NOT DISTINCT FROM g.resolved_at ORDER BY y.created_at DESC, y.id DESC LIMIT 1) r ON true \
         LEFT JOIN LATERAL (SELECT y.evidence, y.proof, y.sealed_url FROM reports y WHERE y.target_type = g.target_type AND y.target_id = g.target_id \
             AND y.status = r.status AND y.resolved_at IS NOT DISTINCT FROM g.resolved_at AND y.proof IS NOT NULL \
             ORDER BY (y.proof = 'verified') DESC, y.created_at DESC LIMIT 1) e ON true \
         LEFT JOIN LATERAL (SELECT x.url, x.media_type FROM reports y JOIN media x ON x.id = y.media_id WHERE y.target_type = g.target_type AND y.target_id = g.target_id \
             AND y.status = r.status AND y.resolved_at IS NOT DISTINCT FROM g.resolved_at ORDER BY y.created_at DESC LIMIT 1) copy ON true \
         LEFT JOIN users o ON o.id = r.owner_id \
         LEFT JOIN posts p ON r.target_type = 'post' AND p.id = r.target_id \
         LEFT JOIN comments c ON r.target_type = 'comment' AND c.id = r.target_id \
         LEFT JOIN stories st ON r.target_type = 'story' AND st.id = r.target_id \
         LEFT JOIN messages m ON r.target_type = 'message' AND m.id = r.target_id \
         LEFT JOIN series se ON r.target_type = 'series' AND se.id = r.target_id \
         LEFT JOIN LATERAL (SELECT reported_words(r.target_type, r.target_id) AS words) now ON true \
         ORDER BY g.place",
        decisions::made_with("d", "r.resolved_at"),
        UNDOABLE = decisions::UNDOABLE
    )))
    .bind(q.status.filter(|s| !s.is_empty()))
    .bind(&q.kind)
    .bind(&q.reason)
    .bind(q.offset.max(0))
    .bind(left_out(&actor))
    .bind(actor.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

async fn owner_of(s: &AppState, target_type: &str, id: Uuid) -> AppResult<Option<Uuid>> {
    let sql = match target_type {
        "post" => "SELECT author_id FROM posts WHERE id = $1",
        "comment" => "SELECT author_id FROM comments WHERE id = $1",
        "story" => "SELECT author_id FROM stories WHERE id = $1",
        "message" => "SELECT sender_id FROM messages WHERE id = $1",
        "series" => "SELECT author_id FROM series WHERE id = $1",
        _ => "SELECT id FROM users WHERE id = $1",
    };
    Ok(sqlx::query_scalar::<_, Option<Uuid>>(sql)
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .flatten())
}

async fn take_down(s: &AppState, target_type: &str, id: Uuid) -> AppResult<()> {
    match target_type {
        "post" => {
            // One its author had deleted already stays marked as theirs (see `restore_post`), but
            // they can't undo that any more.
            sqlx::query(
                "UPDATE posts SET status = 'removed', removed_from = NULL, \
                   removed_by = CASE WHEN status = 'removed' THEN removed_by END \
                 WHERE id = $1 AND status <> 'draft' AND removed_from IS DISTINCT FROM 'draft'",
            )
            .bind(id)
            .execute(&s.db)
            .await?;
        }
        "comment" => {
            if let Some(pid) =
                sqlx::query_scalar::<_, Uuid>("SELECT post_id FROM comments WHERE id = $1")
                    .bind(id)
                    .fetch_optional(&s.db)
                    .await?
            {
                remove_comment(s, id, pid, None).await?;
            }
        }
        "story" => {
            sqlx::query(
                "UPDATE stories SET status = 'removed', removed_at = NULL, \
                   removed_by = CASE WHEN status = 'removed' THEN removed_by END WHERE id = $1",
            )
            .bind(id)
            .execute(&s.db)
            .await?;
        }
        "series" => {
            sqlx::query("UPDATE series SET status = 'removed' WHERE id = $1")
                .bind(id)
                .execute(&s.db)
                .await?;
        }
        "message" => messages::take_down(s, id).await?,
        _ => {}
    }
    Ok(())
}

async fn resolve(
    State(s): State<AppState>,
    ModUser(actor): ModUser,
    Path(id): Path<Uuid>,
    Json(mut b): Json<Ruling>,
) -> AppResult<Json<Value>> {
    b.check()?;
    let status = settle(&s, &actor, id, &b).await?;
    Ok(Json(json!({ "status": status })))
}

/// Does the same to several reports.
async fn bulk_reports(
    State(s): State<AppState>,
    ModUser(actor): ModUser,
    Json(mut b): Json<Bulk>,
) -> AppResult<Json<Value>> {
    b.check(&[
        "dismiss",
        "adults_only",
        "remove",
        "warn",
        "suspend",
        "ban",
        "reopen",
        "undo",
    ])?;
    let mut out = Outcome::default();
    for id in &b.ids {
        let res = settle(&s, &actor, *id, &b.ruling).await;
        out.add(*id, res.map(|_| ()));
    }
    Ok(out.answer())
}

/// Acts on what a report is about, and settles every open report about the same thing.
/// "adults_only" keeps a post from under-18s and visitors. "remove" takes the content down. "warn", "suspend" and "ban" do that too, and act on its
/// owner. "reopen" puts settled reports back in the queue, without undoing what was done. "undo" does both, after
/// "remove" or "adults_only".
async fn settle(s: &AppState, actor: &AuthUser, id: Uuid, r: &Ruling) -> AppResult<&'static str> {
    type Found = (String, Uuid, String, Option<DateTime<Utc>>, Option<Uuid>);
    let (target_type, target_id, now, resolved_at, owner): Found = sqlx::query_as(
        "SELECT target_type, target_id, status, resolved_at, owner_id FROM reports WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That report is gone".into()))?;
    not_about_self(actor, owner)?;
    let action = r.action.as_str();
    if action == "reopen" || action == "undo" {
        if action == "undo" {
            let undone = match resolved_at.filter(|_| now == "actioned") {
                Some(at) => decisions::take_back(s, actor.id, &target_type, target_id, at).await?,
                None => false,
            };
            if !undone {
                return Err(AppError::Conflict(
                    "This can't be undone here. Removed messages are gone for good, and warnings and suspensions stand on their own"
                        .into(),
                ));
            }
        }
        reopen(s, &target_type, target_id, resolved_at).await?;
        audit(
            s,
            actor.id,
            &format!("report_{action}"),
            &target_type,
            target_id,
            &r.note,
        )
        .await?;
        return Ok("open");
    }
    if now != "open" {
        return Err(AppError::Conflict(
            "Another moderator already handled this report".into(),
        ));
    }
    let status = match action {
        "dismiss" => "dismissed",
        "remove" if target_type == "user" => {
            return Err(AppError::BadRequest(
                "An account can't be removed. Warn, suspend or ban it, or dismiss the report"
                    .into(),
            ))
        }
        "adults_only" if target_type != "post" => {
            return Err(AppError::BadRequest(
                "Only posts can be marked for adults only".into(),
            ))
        }
        "adults_only" => {
            let reason = match &r.reason {
                Some(x) => x.clone(),
                None => usual_reason(s, &target_type, target_id).await?,
            };
            let changed = sqlx::query(
                "UPDATE posts SET adults_only_by_author = adults_only, adults_only = true, adults_only_by_team = true \
                 WHERE id = $1 AND status = 'active' AND NOT adults_only_by_team",
            )
            .bind(target_id)
            .execute(&s.db)
            .await?
            .rows_affected()
                > 0;
            if let (true, Some(owner)) = (changed, owner) {
                decisions::record(
                    s,
                    decisions::New {
                        user: owner,
                        kind: "adults_only",
                        reason: &reason,
                        message: &r.message,
                        target: Some(("post", target_id)),
                        // It wasn't taken down, so there's nothing to put back.
                        was_live: false,
                        days: None,
                        by: actor.id,
                    },
                )
                .await?;
            }
            "actioned"
        }
        "remove" | "warn" | "suspend" | "ban" => {
            // Checked first, so nothing is taken down when the rest isn't allowed.
            match owner {
                Some(owner) if action != "remove" => check_power(s, actor, owner, action).await?,
                None if action == "warn" || action == "suspend" => {
                    return Err(AppError::BadRequest("That account is gone".into()))
                }
                _ => {}
            }
            let was_live = is_live(s, &target_type, target_id).await?;
            take_down(s, &target_type, target_id).await?;
            if let Some(owner) = owner {
                let kind = match action {
                    "warn" => Some("warning"),
                    "suspend" => Some("suspension"),
                    "ban" if ban(s, actor.id, owner, &r.note).await? => Some("ban"),
                    // Nothing changed for them if it was gone already.
                    _ => was_live.then_some("removal"),
                };
                let reason = match &r.reason {
                    Some(x) => x.clone(),
                    None => usual_reason(s, &target_type, target_id).await?,
                };
                if let Some(kind) = kind {
                    decisions::record(
                        s,
                        decisions::New {
                            user: owner,
                            kind,
                            reason: &reason,
                            message: &r.message,
                            target: (target_type != "user").then_some((&target_type, target_id)),
                            was_live,
                            days: r.days.filter(|_| kind == "suspension"),
                            by: actor.id,
                        },
                    )
                    .await?;
                }
            }
            "actioned"
        }
        _ => {
            return Err(AppError::BadRequest(
                "Action is dismiss, adults_only, remove, warn, suspend, ban, reopen or undo".into(),
            ))
        }
    };
    sqlx::query("UPDATE reports SET status = $3, resolved_by = $2, resolved_at = now(), note = $5 WHERE target_type = $4 AND target_id = $1 AND status = 'open'")
        .bind(target_id)
        .bind(actor.id)
        .bind(status)
        .bind(&target_type)
        .bind(&r.note)
        .execute(&s.db)
        .await?;
    let action = format!("report_{action}");
    audit(s, actor.id, &action, &target_type, target_id, &r.note).await?;
    Ok(status)
}

/// Whether people can still see this. Always false for accounts, which aren't taken down.
async fn is_live(s: &AppState, target_type: &str, id: Uuid) -> AppResult<bool> {
    let sql = match target_type {
        "post" => "SELECT EXISTS (SELECT 1 FROM posts WHERE id = $1 AND status = 'active')",
        "comment" => "SELECT EXISTS (SELECT 1 FROM comments WHERE id = $1 AND status = 'active')",
        "story" => "SELECT EXISTS (SELECT 1 FROM stories WHERE id = $1 AND status = 'active')",
        "message" => "SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND deleted_at IS NULL)",
        "series" => "SELECT EXISTS (SELECT 1 FROM series WHERE id = $1 AND status = 'active')",
        _ => return Ok(false),
    };
    Ok(sqlx::query_scalar(sql).bind(id).fetch_one(&s.db).await?)
}

/// What most people reported it for.
async fn usual_reason(s: &AppState, target_type: &str, id: Uuid) -> AppResult<String> {
    Ok(sqlx::query_scalar(
        "SELECT reason FROM reports WHERE target_type = $1 AND target_id = $2 AND status = 'open' \
         GROUP BY reason ORDER BY count(*) DESC, max(created_at) DESC LIMIT 1",
    )
    .bind(target_type)
    .bind(id)
    .fetch_optional(&s.db)
    .await?
    .unwrap_or_else(|| "other".into()))
}

/// Puts reports that were settled together back in the queue, except from people who have
/// reported the same thing again since.
async fn reopen(
    s: &AppState,
    target_type: &str,
    target_id: Uuid,
    resolved_at: Option<DateTime<Utc>>,
) -> AppResult<()> {
    let n = sqlx::query(
        "UPDATE reports r SET status = 'open', resolved_by = NULL, resolved_at = NULL, note = '' \
         WHERE target_type = $1 AND target_id = $2 AND resolved_at = $3 AND status <> 'open' \
           AND NOT EXISTS (SELECT 1 FROM reports o WHERE o.reporter_id = r.reporter_id AND o.target_type = $1 AND o.target_id = $2 AND o.status = 'open')",
    )
    .bind(target_type)
    .bind(target_id)
    .bind(resolved_at)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::Conflict("This report is open already".into()));
    }
    Ok(())
}

#[derive(Deserialize)]
struct Note {
    #[serde(default)]
    note: String,
}

async fn remove_post(
    State(s): State<AppState>,
    ModUser(admin): ModUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Note>,
) -> AppResult<Json<Value>> {
    let was_live = is_live(&s, "post", id).await?;
    take_down(&s, "post", id).await?;
    if let (true, Some(author)) = (was_live, owner_of(&s, "post", id).await?) {
        if author != admin.id {
            decisions::record(&s, decisions::removal(author, "post", id, admin.id)).await?;
        }
    }
    audit(&s, admin.id, "remove_post", "post", id, &b.note).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Serialize, sqlx::FromRow)]
struct ActionRow {
    id: Uuid,
    admin: Option<String>,
    action: String,
    target_type: String,
    target_id: Uuid,
    note: String,
    created_at: DateTime<Utc>,
}

async fn actions(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Vec<ActionRow>>> {
    let rows = sqlx::query_as::<_, ActionRow>(
        "SELECT a.id, u.username::text AS admin, a.action, a.target_type, a.target_id, a.note, a.created_at \
         FROM admin_actions a LEFT JOIN users u ON u.id = a.admin_id ORDER BY a.created_at DESC LIMIT 200",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

// ---------- ads ----------

#[derive(Serialize, sqlx::FromRow)]
struct AdAdminRow {
    #[sqlx(flatten)]
    #[serde(flatten)]
    ad: AdView,
    surfaces: Vec<String>,
    active: bool,
    impressions: i64,
    clicks: i64,
}

const AD_COLS: &str = "id, advertiser, headline, body, media_url, media_type, cta_label, cta_url, created_at, surfaces, active, impressions, clicks";

async fn list_ads(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Vec<AdAdminRow>>> {
    Ok(Json(
        sqlx::query_as::<_, AdAdminRow>(sqlx::AssertSqlSafe(format!(
            "SELECT {AD_COLS} FROM ads ORDER BY created_at DESC"
        )))
        .fetch_all(&s.db)
        .await?,
    ))
}

#[derive(Deserialize)]
struct AdInput {
    advertiser: Option<String>,
    headline: Option<String>,
    body: Option<String>,
    media_url: Option<String>,
    media_type: Option<String>,
    cta_label: Option<String>,
    cta_url: Option<String>,
    surfaces: Option<Vec<String>>,
    active: Option<bool>,
}

fn check_ad(b: &AdInput) -> AppResult<()> {
    if let Some(u) = &b.cta_url {
        if !(u.starts_with("https://") || u.starts_with("http://")) || u.len() > 500 {
            return Err(AppError::BadRequest(
                "The link must start with https://".into(),
            ));
        }
    }
    if let Some(m) = &b.media_url {
        if !m.is_empty() && !(m.starts_with("/media/") || m.starts_with("https://")) {
            return Err(AppError::BadRequest(
                "Media must be an uploaded file or an https link".into(),
            ));
        }
    }
    if let Some(t) = &b.media_type {
        if t != "image" && t != "video" {
            return Err(AppError::BadRequest("Media type is image or video".into()));
        }
    }
    if let Some(sf) = &b.surfaces {
        if sf.is_empty() || sf.iter().any(|x| x != "feed" && x != "reels") {
            return Err(AppError::BadRequest(
                "Surfaces are feed and/or reels".into(),
            ));
        }
    }
    Ok(())
}

async fn create_ad(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Json(b): Json<AdInput>,
) -> AppResult<Json<Value>> {
    check_ad(&b)?;
    let (Some(adv), Some(head), Some(url)) = (&b.advertiser, &b.headline, &b.cta_url) else {
        return Err(AppError::BadRequest(
            "Advertiser, headline and link are required".into(),
        ));
    };
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO ads (id, advertiser, headline, body, media_url, media_type, cta_label, cta_url, surfaces, active) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    )
    .bind(id)
    .bind(adv.trim())
    .bind(head.trim())
    .bind(b.body.as_deref().unwrap_or("").trim())
    .bind(b.media_url.as_deref().map(media_links::stored).filter(|m| !m.is_empty()))
    .bind(b.media_type.as_deref().unwrap_or("image"))
    .bind(b.cta_label.as_deref().unwrap_or("Learn more"))
    .bind(url.trim())
    .bind(b.surfaces.clone().unwrap_or_else(|| vec!["feed".into(), "reels".into()]))
    .bind(b.active.unwrap_or(true))
    .execute(&s.db)
    .await?;
    audit(&s, admin.id, "create_ad", "ad", id, "").await?;
    Ok(Json(json!({ "id": id })))
}

async fn update_ad(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<AdInput>,
) -> AppResult<Json<Value>> {
    check_ad(&b)?;
    let n = sqlx::query(
        "UPDATE ads SET advertiser = COALESCE($2, advertiser), headline = COALESCE($3, headline), body = COALESCE($4, body), \
           media_url = COALESCE($5, media_url), media_type = COALESCE($6, media_type), cta_label = COALESCE($7, cta_label), \
           cta_url = COALESCE($8, cta_url), surfaces = COALESCE($9, surfaces), active = COALESCE($10, active) WHERE id = $1",
    )
    .bind(id)
    .bind(&b.advertiser)
    .bind(&b.headline)
    .bind(&b.body)
    .bind(b.media_url.as_deref().map(media_links::stored))
    .bind(&b.media_type)
    .bind(&b.cta_label)
    .bind(&b.cta_url)
    .bind(&b.surfaces)
    .bind(b.active)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound("That ad is gone".into()));
    }
    audit(&s, admin.id, "update_ad", "ad", id, "").await?;
    Ok(Json(json!({ "ok": true })))
}

async fn delete_ad(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM ads WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    audit(&s, admin.id, "delete_ad", "ad", id, "").await?;
    Ok(Json(json!({ "deleted": true })))
}
