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
    auth::{AdminUser, AuthUser},
    error::{AppError, AppResult},
    hub, media_links, ratelimit,
    routes::{comments::remove_comment, human},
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
    "other",
];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/reports", post(report))
        .route("/admin/stats", get(stats))
        .route("/admin/users", get(users))
        .route("/admin/users/{id}", patch(update_user))
        .route("/admin/reports", get(reports))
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
        _ => return Err(AppError::BadRequest("Unknown report type".into())),
    };
    // Only people in a chat can report its messages: a report shows the message to the team.
    let mine = if table == "messages" {
        "conversation_id IN (SELECT conversation_id FROM conversation_members WHERE user_id = $2)"
    } else {
        "$2::uuid IS NOT NULL"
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
    sqlx::query(
        "INSERT INTO reports (id, reporter_id, target_type, target_id, reason, details, media_id) VALUES ($1,$2,$3,$4,$5,$6,$7) \
         ON CONFLICT (reporter_id, target_type, target_id) WHERE status = 'open' DO NOTHING",
    )
    .bind(Uuid::now_v7())
    .bind(user.id)
    .bind(&b.target_type)
    .bind(b.target_id)
    .bind(&b.reason)
    .bind(&details)
    .bind(b.media_id)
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
    let open_reports = q("SELECT count(*) FROM reports WHERE status = 'open'").await?;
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
}

#[derive(Deserialize)]
struct UserQuery {
    #[serde(default)]
    q: String,
    status: Option<String>,
    /// "admin" lists admins only.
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
           (u.google_sub IS NOT NULL) AS google_linked \
         FROM users u \
         WHERE (u.username::text ILIKE $1 OR u.display_name ILIKE $1 OR COALESCE(u.email::text, '') ILIKE $1 OR COALESCE(u.phone, '') ILIKE $1) \
           AND ($2::text IS NULL OR u.status = $2) \
           AND ($4::text IS NULL OR u.role = $4) \
           AND ($5::bool IS NULL OR (u.email IS NOT NULL AND (u.email_verified_at IS NOT NULL) = $5)) \
         ORDER BY u.created_at DESC LIMIT 50 OFFSET $3",
    )
    .bind(like)
    .bind(q.status.filter(|s| !s.is_empty()))
    .bind(q.offset.max(0))
    .bind(q.role.filter(|r| r == "admin" || r == "user"))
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
    if id == admin.id {
        return Err(AppError::BadRequest(
            "You can't change your own account here".into(),
        ));
    }
    let target_role: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = $1")
        .bind(id)
        .fetch_optional(&s.db)
        .await?;
    let target_role = target_role.ok_or_else(|| AppError::NotFound("No such user".into()))?;
    if let Some(st) = &b.status {
        if st != "active" && st != "banned" {
            return Err(AppError::BadRequest("Status is active or banned".into()));
        }
        // One admin can't lock out another in a single click; remove their admin role first,
        // which is logged.
        if st == "banned" && target_role == "admin" && b.role.as_deref() != Some("user") {
            return Err(AppError::BadRequest(
                "Remove their admin role before banning them".into(),
            ));
        }
        sqlx::query("UPDATE users SET status = $2, updated_at = now() WHERE id = $1")
            .bind(id)
            .bind(st)
            .execute(&s.db)
            .await?;
        if st == "banned" {
            sqlx::query(
                "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
            )
            .bind(id)
            .execute(&s.db)
            .await?;
            hub::close(&s, id, hub::Ended::All).await;
            human::discount_flags(&s, id).await?;
        }
        audit(
            &s,
            admin.id,
            if st == "banned" {
                "ban_user"
            } else {
                "unban_user"
            },
            "user",
            id,
            &b.note,
        )
        .await?;
    }
    if let Some(r) = &b.role {
        if r != "user" && r != "admin" {
            return Err(AppError::BadRequest("Role is user or admin".into()));
        }
        if r == "admin" {
            let ok: bool = sqlx::query_scalar("SELECT status = 'active' FROM users WHERE id = $1")
                .bind(id)
                .fetch_one(&s.db)
                .await?;
            if !ok {
                return Err(AppError::BadRequest(
                    "Unban them before making them an admin".into(),
                ));
            }
        }
        sqlx::query("UPDATE users SET role = $2, updated_at = now() WHERE id = $1")
            .bind(id)
            .bind(r)
            .execute(&s.db)
            .await?;
        audit(&s, admin.id, &format!("set_role_{r}"), "user", id, &b.note).await?;
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Serialize, sqlx::FromRow)]
struct ReportRow {
    id: Uuid,
    target_type: String,
    target_id: Uuid,
    reason: String,
    details: String,
    status: String,
    created_at: DateTime<Utc>,
    reporter: Option<String>,
    /// How many open reports the same target has.
    open_on_target: i64,
    /// A short description of what was reported.
    preview: Option<String>,
    preview_url: Option<String>,
    /// What the reporter shared of an encrypted attachment, and its type.
    evidence_url: Option<String>,
    evidence_type: Option<String>,
    target_owner: Option<String>,
}

#[derive(Deserialize)]
struct ReportQuery {
    status: Option<String>,
    #[serde(default)]
    offset: i64,
}

async fn reports(
    State(s): State<AppState>,
    _a: AdminUser,
    Query(q): Query<ReportQuery>,
) -> AppResult<Json<Vec<ReportRow>>> {
    let rows = sqlx::query_as::<_, ReportRow>(
        "SELECT r.id, r.target_type, r.target_id, r.reason, r.details, r.status, r.created_at, ru.username::text AS reporter, \
           (SELECT count(*) FROM reports r2 WHERE r2.target_id = r.target_id AND r2.status = 'open') AS open_on_target, \
           CASE r.target_type \
             WHEN 'post' THEN (SELECT left(caption, 200) FROM posts WHERE id = r.target_id) \
             WHEN 'comment' THEN (SELECT left(body, 200) FROM comments WHERE id = r.target_id) \
             WHEN 'story' THEN (SELECT left(caption, 200) FROM stories WHERE id = r.target_id) \
             WHEN 'user' THEN (SELECT username::text || ' · ' || left(bio, 150) FROM users WHERE id = r.target_id) \
             WHEN 'message' THEN (SELECT CASE WHEN encrypted THEN '[End-to-end encrypted: only what the reporter shared is shown]' ELSE left(body, 200) END FROM messages WHERE id = r.target_id) END AS preview, \
           CASE r.target_type \
             WHEN 'post' THEN (SELECT COALESCE(m.thumb_url, m.url) FROM post_media pm JOIN media m ON m.id = pm.media_id WHERE pm.post_id = r.target_id ORDER BY pm.position LIMIT 1) \
             WHEN 'story' THEN (SELECT COALESCE(m.thumb_url, m.url) FROM stories st JOIN media m ON m.id = st.media_id WHERE st.id = r.target_id) \
             WHEN 'comment' THEN (SELECT attachment_url FROM comments WHERE id = r.target_id) \
             WHEN 'message' THEN (SELECT attachment_url FROM messages WHERE id = r.target_id AND NOT encrypted) \
             WHEN 'user' THEN (SELECT avatar_url FROM users WHERE id = r.target_id) END AS preview_url, \
           (SELECT url FROM media WHERE id = r.media_id) AS evidence_url, \
           (SELECT media_type FROM media WHERE id = r.media_id) AS evidence_type, \
           CASE r.target_type \
             WHEN 'post' THEN (SELECT u.username::text FROM posts x JOIN users u ON u.id = x.author_id WHERE x.id = r.target_id) \
             WHEN 'comment' THEN (SELECT u.username::text FROM comments x JOIN users u ON u.id = x.author_id WHERE x.id = r.target_id) \
             WHEN 'story' THEN (SELECT u.username::text FROM stories x JOIN users u ON u.id = x.author_id WHERE x.id = r.target_id) \
             WHEN 'message' THEN (SELECT u.username::text FROM messages x JOIN users u ON u.id = x.sender_id WHERE x.id = r.target_id) \
             WHEN 'user' THEN (SELECT username::text FROM users WHERE id = r.target_id) END AS target_owner \
         FROM reports r LEFT JOIN users ru ON ru.id = r.reporter_id \
         WHERE r.status = COALESCE($1, 'open') ORDER BY r.created_at DESC LIMIT 50 OFFSET $2",
    )
    .bind(q.status.filter(|s| !s.is_empty()))
    .bind(q.offset.max(0))
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct Resolve {
    /// "dismiss", "remove" (take the content down) or "ban" (remove and ban its owner).
    action: String,
    #[serde(default)]
    note: String,
}

async fn owner_of(s: &AppState, target_type: &str, id: Uuid) -> AppResult<Option<Uuid>> {
    let sql = match target_type {
        "post" => "SELECT author_id FROM posts WHERE id = $1",
        "comment" => "SELECT author_id FROM comments WHERE id = $1",
        "story" => "SELECT author_id FROM stories WHERE id = $1",
        "message" => "SELECT sender_id FROM messages WHERE id = $1",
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
            sqlx::query("UPDATE posts SET status = 'removed', removed_by = NULL WHERE id = $1")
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
            sqlx::query("UPDATE stories SET status = 'removed' WHERE id = $1")
                .bind(id)
                .execute(&s.db)
                .await?;
        }
        "message" => {
            sqlx::query(
                "UPDATE messages SET deleted_at = COALESCE(deleted_at, now()) WHERE id = $1",
            )
            .bind(id)
            .execute(&s.db)
            .await?;
            // The sealed copies of an encrypted message go too, like when it's unsent.
            sqlx::query("DELETE FROM message_envelopes WHERE message_id = $1")
                .bind(id)
                .execute(&s.db)
                .await?;
            crate::routes::sealed::forget(s, id).await?;
        }
        _ => {}
    }
    Ok(())
}

async fn resolve(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Resolve>,
) -> AppResult<Json<Value>> {
    let (target_type, target_id): (String, Uuid) =
        sqlx::query_as("SELECT target_type, target_id FROM reports WHERE id = $1")
            .bind(id)
            .fetch_optional(&s.db)
            .await?
            .ok_or_else(|| AppError::NotFound("That report is gone".into()))?;
    let status = match b.action.as_str() {
        "dismiss" => "dismissed",
        "remove" => {
            take_down(&s, &target_type, target_id).await?;
            "actioned"
        }
        "ban" => {
            let owner = owner_of(&s, &target_type, target_id).await?;
            if let Some(owner) = owner {
                if owner == admin.id {
                    return Err(AppError::BadRequest("You can't ban yourself".into()));
                }
                // The same rule as banning from the user list.
                let role: String = sqlx::query_scalar("SELECT role FROM users WHERE id = $1")
                    .bind(owner)
                    .fetch_one(&s.db)
                    .await?;
                if role == "admin" {
                    return Err(AppError::BadRequest(
                        "Remove their admin role before banning them".into(),
                    ));
                }
            }
            take_down(&s, &target_type, target_id).await?;
            if let Some(owner) = owner {
                sqlx::query("UPDATE users SET status = 'banned' WHERE id = $1")
                    .bind(owner)
                    .execute(&s.db)
                    .await?;
                sqlx::query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL").bind(owner).execute(&s.db).await?;
                hub::close(&s, owner, hub::Ended::All).await;
                human::discount_flags(&s, owner).await?;
                audit(&s, admin.id, "ban_user", "user", owner, &b.note).await?;
            }
            "actioned"
        }
        _ => {
            return Err(AppError::BadRequest(
                "Action is dismiss, remove or ban".into(),
            ))
        }
    };
    // Close every open report about the same thing.
    sqlx::query("UPDATE reports SET status = $3, resolved_by = $2, resolved_at = now() WHERE target_type = $4 AND target_id = $1 AND status = 'open'")
        .bind(target_id)
        .bind(admin.id)
        .bind(status)
        .bind(&target_type)
        .execute(&s.db)
        .await?;
    audit(
        &s,
        admin.id,
        &format!("report_{}", b.action),
        &target_type,
        target_id,
        &b.note,
    )
    .await?;
    Ok(Json(json!({ "status": status })))
}

#[derive(Deserialize)]
struct Note {
    #[serde(default)]
    note: String,
}

async fn remove_post(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Note>,
) -> AppResult<Json<Value>> {
    take_down(&s, "post", id).await?;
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
