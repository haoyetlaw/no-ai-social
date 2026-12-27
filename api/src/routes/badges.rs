//! Badges beside names: Verified creator and Verified brand (applied for, reviewed by an admin),
//! Human (one click for now), Vouched human (see human.rs) and Beta (every new account while
//! the beta switch is on). The database function `user_badges` decides what shows.
#![allow(clippy::type_complexity)] // row tuples read straight from SQL
use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AdminUser, AuthUser},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::admin::audit,
    state::AppState,
};

/// Badges an admin can hand out or take away here. Vouched human has its own route in human.rs.
const ADMIN_BADGES: &[&str] = &["creator", "brand", "human", "beta"];
const MAX_LINKS: usize = 5;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/badges/me", get(mine))
        .route("/badges/human", post(verify_human))
        .route("/badges/requests", post(apply))
        .route("/badges/requests/mine", axum::routing::delete(withdraw))
        .route("/admin/badges", get(admin_summary))
        .route("/admin/badges/requests", get(admin_requests))
        .route("/admin/badges/requests/{id}/review", post(review))
        .route("/admin/badges/holders", get(holders))
        .route("/admin/badges/beta", post(set_beta))
        .route("/admin/badges/beta/everyone", post(beta_everyone))
        .route(
            "/admin/users/{id}/badges/{badge}",
            post(grant).delete(revoke),
        )
}

#[derive(Serialize, sqlx::FromRow)]
struct RequestRow {
    #[sqlx(rename = "request_id")]
    id: Uuid,
    kind: String,
    legal_name: String,
    category: String,
    links: Vec<String>,
    note: String,
    status: String,
    admin_note: String,
    reviewed_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
}

const REQUEST_COLUMNS: &str =
    "r.id AS request_id, r.kind, r.legal_name, r.category, r.links, r.note, r.status, r.admin_note, r.reviewed_at, r.created_at";

async fn beta_on(s: &AppState) -> AppResult<bool> {
    let v: Option<String> =
        sqlx::query_scalar("SELECT value FROM site_settings WHERE key = 'beta_badge'")
            .fetch_optional(&s.db)
            .await?;
    Ok(v.as_deref() == Some("true"))
}

/// The signed-in person's badges, and their latest creator or brand request.
async fn mine(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let (badges, human, verified_kind): (Vec<String>, bool, Option<String>) = sqlx::query_as(
        "SELECT user_badges(u), u.human_verified_at IS NOT NULL OR u.vouched_at IS NOT NULL, u.verified_kind \
         FROM users u WHERE u.id = $1",
    )
    .bind(user.id)
    .fetch_one(&s.db)
    .await?;
    let request = sqlx::query_as::<_, RequestRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {REQUEST_COLUMNS} FROM badge_requests r WHERE r.user_id = $1 AND r.status <> 'withdrawn' \
         ORDER BY r.created_at DESC LIMIT 1"
    )))
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    Ok(Json(json!({
        "badges": badges,
        "human": human,
        "verified_kind": verified_kind,
        "request": request,
    })))
}

/// "Verify I'm human". One click for now; a real check can go here later.
async fn verify_human(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let badges: Vec<String> = sqlx::query_scalar(
        "UPDATE users u SET human_verified_at = COALESCE(human_verified_at, now()) WHERE id = $1 \
         RETURNING user_badges(u)",
    )
    .bind(user.id)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({ "badges": badges })))
}

#[derive(Deserialize)]
struct ApplyBody {
    kind: String,
    legal_name: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    links: Vec<String>,
    #[serde(default)]
    note: String,
}

fn clean_links(links: &[String]) -> AppResult<Vec<String>> {
    let out: Vec<String> = links
        .iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .map(|l| {
            if l.starts_with("http://") || l.starts_with("https://") {
                l
            } else {
                format!("https://{l}")
            }
        })
        .collect();
    if out.is_empty() {
        return Err(AppError::BadRequest(
            "Add at least one link where we can check it's you, like an official website or another profile".into(),
        ));
    }
    if out.len() > MAX_LINKS {
        return Err(AppError::BadRequest(format!("Add up to {MAX_LINKS} links")));
    }
    if out
        .iter()
        .any(|l| l.chars().count() > 300 || l.contains(char::is_whitespace))
    {
        return Err(AppError::BadRequest(
            "One of the links doesn't look right".into(),
        ));
    }
    Ok(out)
}

/// Apply for a Verified creator or Verified brand badge. One open request at a time.
async fn apply(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<ApplyBody>,
) -> AppResult<Json<Value>> {
    if b.kind != "creator" && b.kind != "brand" {
        return Err(AppError::BadRequest("Pick creator or brand".into()));
    }
    let legal_name = b.legal_name.trim().to_string();
    if legal_name.is_empty() || legal_name.chars().count() > 100 {
        return Err(AppError::BadRequest(if b.kind == "brand" {
            "Add the company's name (up to 100 characters)".into()
        } else {
            "Add your real name (up to 100 characters)".into()
        }));
    }
    let category = b.category.trim().to_string();
    if category.chars().count() > 60 {
        return Err(AppError::BadRequest("Keep the category short".into()));
    }
    let note = b.note.trim().to_string();
    if note.chars().count() > 1000 {
        return Err(AppError::BadRequest(
            "Keep the note under 1000 characters".into(),
        ));
    }
    let links = clean_links(&b.links)?;
    let current: Option<String> =
        sqlx::query_scalar("SELECT verified_kind FROM users WHERE id = $1")
            .bind(user.id)
            .fetch_one(&s.db)
            .await?;
    if current.as_deref() == Some(b.kind.as_str()) {
        return Err(AppError::Conflict("You already have this badge".into()));
    }
    ratelimit::check(&s, &format!("badgereq:{}", user.id), 5, 7 * 24 * 3600).await?;
    let id = Uuid::now_v7();
    let r = sqlx::query(
        "INSERT INTO badge_requests (id, user_id, kind, legal_name, category, links, note) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.kind)
    .bind(&legal_name)
    .bind(&category)
    .bind(&links)
    .bind(&note)
    .execute(&s.db)
    .await?;
    if r.rows_affected() == 0 {
        return Err(AppError::Conflict(
            "You already have a request waiting for review".into(),
        ));
    }
    Ok(Json(json!({ "id": id, "status": "pending" })))
}

async fn withdraw(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    sqlx::query(
        "UPDATE badge_requests SET status = 'withdrawn' WHERE user_id = $1 AND status = 'pending'",
    )
    .bind(user.id)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}

// ---- Admin ----

/// Counts for the Badges tab, and the beta switch.
async fn admin_summary(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let c: (i64, i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT \
           count(*) FILTER (WHERE verified_kind = 'creator'), \
           count(*) FILTER (WHERE verified_kind = 'brand'), \
           count(*) FILTER (WHERE vouched_at IS NOT NULL), \
           count(*) FILTER (WHERE human_verified_at IS NOT NULL OR vouched_at IS NOT NULL), \
           count(*) FILTER (WHERE beta_badge), \
           count(*) FILTER (WHERE NOT beta_badge), \
           (SELECT count(*) FROM badge_requests WHERE status = 'pending') \
         FROM users WHERE status = 'active'",
    )
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({
        "creator": c.0,
        "brand": c.1,
        "vouched": c.2,
        "human": c.3,
        "beta": c.4,
        "without_beta": c.5,
        "pending": c.6,
        "beta_on": beta_on(&s).await?,
    })))
}

#[derive(Deserialize)]
struct RequestsQuery {
    /// pending (default), approved, rejected or all.
    status: Option<String>,
}

#[derive(Serialize, sqlx::FromRow)]
struct AdminRequestRow {
    #[sqlx(flatten)]
    request: RequestRow,
    #[sqlx(flatten)]
    user: UserSummary,
    email: Option<String>,
    email_verified: bool,
    followers: i64,
    posts: i64,
    joined: DateTime<Utc>,
    current_kind: Option<String>,
    reviewer: Option<String>,
}

async fn admin_requests(
    State(s): State<AppState>,
    _a: AdminUser,
    Query(q): Query<RequestsQuery>,
) -> AppResult<Json<Vec<AdminRequestRow>>> {
    let status = q.status.unwrap_or_else(|| "pending".into());
    let status = (status != "all").then_some(status);
    // Oldest first for the queue, newest first for history.
    let order = if status.as_deref() == Some("pending") {
        "r.created_at"
    } else {
        "r.created_at DESC"
    };
    let rows = sqlx::query_as::<_, AdminRequestRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {REQUEST_COLUMNS}, {SUMMARY_COLUMNS}, u.email::text AS email, \
           (u.email_verified_at IS NOT NULL) AS email_verified, \
           (SELECT count(*) FROM follows f WHERE f.followee_id = u.id AND f.status = 'accepted') AS followers, \
           (SELECT count(*) FROM posts p WHERE p.author_id = u.id AND p.status = 'active') AS posts, \
           u.created_at AS joined, u.verified_kind AS current_kind, rv.username::text AS reviewer \
         FROM badge_requests r JOIN users u ON u.id = r.user_id LEFT JOIN users rv ON rv.id = r.reviewed_by \
         WHERE ($1::text IS NULL OR r.status = $1) AND r.status <> 'withdrawn' \
         ORDER BY {order} LIMIT 200"
    )))
    .bind(status)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct ReviewBody {
    approve: bool,
    /// Shown to the applicant when turned down.
    #[serde(default)]
    note: String,
}

async fn review(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<ReviewBody>,
) -> AppResult<Json<Value>> {
    let note = b.note.trim().to_string();
    if note.chars().count() > 500 {
        return Err(AppError::BadRequest(
            "Keep the note under 500 characters".into(),
        ));
    }
    let mut tx = s.db.begin().await?;
    let row: Option<(Uuid, String)> = sqlx::query_as(
        "UPDATE badge_requests SET status = $2, admin_note = $3, reviewed_by = $4, reviewed_at = now() \
         WHERE id = $1 AND status = 'pending' RETURNING user_id, kind",
    )
    .bind(id)
    .bind(if b.approve { "approved" } else { "rejected" })
    .bind(&note)
    .bind(admin.id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((user_id, kind)) = row else {
        return Err(AppError::Conflict(
            "This request was already reviewed or withdrawn".into(),
        ));
    };
    if b.approve {
        sqlx::query("UPDATE users SET verified_kind = $2, verified_at = now() WHERE id = $1")
            .bind(user_id)
            .bind(&kind)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    let action = if b.approve {
        "approve_badge"
    } else {
        "reject_badge"
    };
    audit(
        &s,
        admin.id,
        action,
        "user",
        user_id,
        format!("{kind} {note}").trim(),
    )
    .await?;
    Ok(Json(
        json!({ "status": if b.approve { "approved" } else { "rejected" } }),
    ))
}

#[derive(Deserialize)]
struct HoldersQuery {
    badge: String,
    #[serde(default)]
    q: String,
}

#[derive(Serialize, sqlx::FromRow)]
struct Holder {
    #[sqlx(flatten)]
    user: UserSummary,
    since: Option<DateTime<Utc>>,
}

/// Everyone who has a badge, newest first, to look one up or take it away.
async fn holders(
    State(s): State<AppState>,
    _a: AdminUser,
    Query(q): Query<HoldersQuery>,
) -> AppResult<Json<Vec<Holder>>> {
    let (filter, since) = match q.badge.as_str() {
        "creator" => ("u.verified_kind = 'creator'", "u.verified_at"),
        "brand" => ("u.verified_kind = 'brand'", "u.verified_at"),
        "vouched" => ("u.vouched_at IS NOT NULL", "u.vouched_at"),
        "human" => (
            "u.human_verified_at IS NOT NULL AND u.vouched_at IS NULL",
            "u.human_verified_at",
        ),
        "beta" => ("u.beta_badge", "u.created_at"),
        _ => return Err(AppError::BadRequest("Unknown badge".into())),
    };
    let like = format!(
        "%{}%",
        q.q.trim()
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    );
    let rows = sqlx::query_as::<_, Holder>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS}, {since} AS since FROM users u \
         WHERE {filter} AND u.status = 'active' AND (u.username::text ILIKE $1 OR u.display_name ILIKE $1) \
         ORDER BY {since} DESC NULLS LAST LIMIT 100"
    )))
    .bind(like)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct BetaBody {
    enabled: bool,
}

/// The beta switch. Off hides every Beta badge and new accounts stop getting one.
async fn set_beta(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Json(b): Json<BetaBody>,
) -> AppResult<Json<Value>> {
    sqlx::query(
        "INSERT INTO site_settings (key, value, updated_at) VALUES ('beta_badge', $1, now()) \
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
    )
    .bind(b.enabled.to_string())
    .execute(&s.db)
    .await?;
    audit(
        &s,
        admin.id,
        "site_beta_badge",
        "site",
        Uuid::nil(),
        &b.enabled.to_string(),
    )
    .await?;
    Ok(Json(json!({ "beta_on": b.enabled })))
}

/// Gives the Beta badge to every account that doesn't have it, such as those from before badges.
async fn beta_everyone(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
) -> AppResult<Json<Value>> {
    let n = sqlx::query(
        "UPDATE users SET beta_badge = true WHERE NOT beta_badge AND status = 'active'",
    )
    .execute(&s.db)
    .await?
    .rows_affected();
    audit(
        &s,
        admin.id,
        "beta_badge_everyone",
        "site",
        Uuid::nil(),
        &n.to_string(),
    )
    .await?;
    Ok(Json(json!({ "added": n })))
}

async fn set_badge(
    s: &AppState,
    admin: Uuid,
    id: Uuid,
    badge: &str,
    on: bool,
) -> AppResult<Vec<String>> {
    if !ADMIN_BADGES.contains(&badge) {
        return Err(AppError::BadRequest("Unknown badge".into()));
    }
    let sql = match (badge, on) {
        ("creator" | "brand", true) => {
            "UPDATE users u SET verified_kind = $2, verified_at = now() WHERE id = $1 RETURNING user_badges(u)"
        }
        ("creator" | "brand", false) => {
            "UPDATE users u SET verified_kind = NULL, verified_at = NULL \
             WHERE id = $1 AND (verified_kind = $2 OR verified_kind IS NULL) RETURNING user_badges(u)"
        }
        ("human", true) => {
            "UPDATE users u SET human_verified_at = COALESCE(human_verified_at, now()) WHERE id = $1 AND $2 <> '' RETURNING user_badges(u)"
        }
        ("human", false) => {
            "UPDATE users u SET human_verified_at = NULL WHERE id = $1 AND $2 <> '' RETURNING user_badges(u)"
        }
        ("beta", true) => "UPDATE users u SET beta_badge = true WHERE id = $1 AND $2 <> '' RETURNING user_badges(u)",
        _ => "UPDATE users u SET beta_badge = false WHERE id = $1 AND $2 <> '' RETURNING user_badges(u)",
    };
    let badges: Option<Vec<String>> = sqlx::query_scalar(sql)
        .bind(id)
        .bind(badge)
        .fetch_optional(&s.db)
        .await?;
    let Some(badges) = badges else {
        return Err(AppError::NotFound(
            "That account doesn't exist or has a different badge".into(),
        ));
    };
    let action = format!("{}_badge_{badge}", if on { "grant" } else { "revoke" });
    audit(s, admin, &action, "user", id, "").await?;
    Ok(badges)
}

async fn grant(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path((id, badge)): Path<(Uuid, String)>,
) -> AppResult<Json<Value>> {
    let badges = set_badge(&s, admin.id, id, &badge, true).await?;
    Ok(Json(json!({ "badges": badges })))
}

async fn revoke(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path((id, badge)): Path<(Uuid, String)>,
) -> AppResult<Json<Value>> {
    let badges = set_badge(&s, admin.id, id, &badge, false).await?;
    Ok(Json(json!({ "badges": badges })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links_get_a_scheme_and_blanks_drop() {
        let l = clean_links(&["  example.com ".into(), "".into(), "https://x.y/z".into()]).unwrap();
        assert_eq!(l, vec!["https://example.com", "https://x.y/z"]);
    }

    #[test]
    fn links_are_required_and_capped() {
        assert!(clean_links(&[]).is_err());
        assert!(clean_links(&vec!["a.com".to_string(); MAX_LINKS + 1]).is_err());
        assert!(clean_links(&["not a link".into()]).is_err());
    }
}
