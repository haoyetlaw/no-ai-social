//! Admin dashboard: what needs attention, week-on-week numbers, the site's security setup,
//! the email log, and account recovery tools.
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
    auth::{AdminUser, ModUser},
    backups,
    error::{AppError, AppResult},
    lang,
    mailer::{self, Purpose},
    routes::admin::{audit, left_out},
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/admin/pulse", get(pulse))
        .route("/admin/security", get(security))
        .route("/admin/emails", get(emails))
        .route("/admin/email/test", post(test_email))
        .route("/admin/users/{id}/verify-email", post(verify_email))
        .route("/admin/users/{id}/password-reset", post(password_reset))
}

/// This week against last week, plus the queues an admin should look at.
async fn pulse(State(s): State<AppState>, ModUser(user): ModUser) -> AppResult<Json<Value>> {
    let (reports, disputes, appeals, bans): (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(DISTINCT target_id) FROM reports WHERE status = 'open' AND ($1::uuid IS NULL OR owner_id IS DISTINCT FROM $1)), \
                (SELECT count(*) FROM posts WHERE ai_status = 'disputed' AND status = 'active' AND ($1::uuid IS NULL OR author_id <> $1)), \
                (SELECT count(*) FROM decisions WHERE appealed_at IS NOT NULL AND outcome IS NULL AND ($1::uuid IS NULL OR user_id <> $1)), \
                (SELECT count(*) FROM decisions WHERE appealed_at IS NOT NULL AND outcome IS NULL AND kind = 'ban')",
    )
    .bind(left_out(&user))
    .fetch_one(&s.db)
    .await?;
    if user.role != "admin" {
        return Ok(Json(json!({ "attention": {
            "open_reports": reports, "ai_disputes": disputes, "open_appeals": appeals - bans,
        } })));
    }
    let week = |table: &str, extra: &str| {
        format!(
            "SELECT count(*) FILTER (WHERE created_at > now() - interval '7 days'), \
                    count(*) FILTER (WHERE created_at <= now() - interval '7 days' AND created_at > now() - interval '14 days') \
             FROM {table} WHERE created_at > now() - interval '14 days' {extra}"
        )
    };
    let mut out = serde_json::Map::new();
    for (name, table, extra) in [
        ("signups", "users", ""),
        ("posts", "posts", "AND status <> 'draft'"),
        ("comments", "comments", ""),
        ("messages", "messages", ""),
        ("reports", "reports", ""),
    ] {
        let (now, prev): (i64, i64) = sqlx::query_as(sqlx::AssertSqlSafe(week(table, extra)))
            .fetch_one(&s.db)
            .await?;
        out.insert(name.into(), json!({ "this_week": now, "last_week": prev }));
    }
    let attention: (i64, i64, i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM media WHERE status = 'failed' AND created_at > now() - interval '1 day'), \
                (SELECT count(*) FROM media WHERE status = 'processing' AND created_at < now() - interval '1 hour'), \
                (SELECT count(*) FROM email_outbox WHERE status = 'failed' AND created_at > now() - interval '7 days'), \
                (SELECT count(*) FROM users WHERE email IS NOT NULL AND email_verified_at IS NULL AND created_at > now() - interval '7 days'), \
                (SELECT count(*) FROM badge_requests WHERE status = 'pending'), \
                (SELECT count(*) FROM support_tickets WHERE status = 'open'), \
                (SELECT count(*) FROM support_tickets WHERE status = 'open' AND priority IN ('high', 'urgent'))",
    )
    .fetch_one(&s.db)
    .await?;
    out.insert(
        "attention".into(),
        json!({
            "open_reports": reports,
            "ai_disputes": disputes,
            "open_appeals": appeals,
            "failed_uploads_24h": attention.0,
            "stuck_uploads": attention.1,
            "failed_emails_7d": attention.2,
            "unverified_new_7d": attention.3,
            "badge_requests": attention.4,
            "open_tickets": attention.5,
            "urgent_tickets": attention.6,
            "config_warnings": s.config.warnings().len(),
        }),
    );
    Ok(Json(Value::Object(out)))
}

#[derive(Serialize)]
struct Check {
    /// "ok", "warn" or "bad".
    level: &'static str,
    title: String,
    detail: String,
}

fn check(level: &'static str, title: &str, detail: impl Into<String>) -> Check {
    Check {
        level,
        title: title.into(),
        detail: detail.into(),
    }
}

#[derive(Serialize, sqlx::FromRow)]
struct AdminRow {
    id: Uuid,
    username: String,
    email: Option<String>,
    email_verified: bool,
    second_step: bool,
    last_seen: Option<DateTime<Utc>>,
}

/// How the site is set up, in checks an admin can act on. Never returns secrets.
async fn security(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let c = &s.config;
    let mut checks = vec![];
    checks.push(if c.dev_mode {
        check("bad", "Test mode is on", "DEV_MODE=true lets anyone sign in as anyone with simulated Google and on-screen phone codes. Set DEV_MODE=false before real people use the site.")
    } else {
        check("ok", "Test mode is off", "Sign-ins are real.")
    });
    checks.push(if c.jwt_secret.len() >= 32 && !c.jwt_secret.contains("change-me") {
        check("ok", "Sign-in secret is strong", "JWT_SECRET is long and not the default.")
    } else {
        check("bad", "Sign-in secret is the default", "Anyone who knows JWT_SECRET can forge sign-ins. Set it to the output of `openssl rand -hex 32`.")
    });
    checks.push(match &c.google_client_id {
        Some(_) => check(
            "ok",
            "Google sign-in is live",
            "Tokens are checked against Google's keys and your client ID.",
        ),
        None if c.dev_mode => check(
            "warn",
            "Google sign-in is simulated",
            "Add GOOGLE_CLIENT_ID to use real Google accounts. See docs/OPERATIONS.md.",
        ),
        None => check(
            "warn",
            "Google sign-in is off",
            "Add GOOGLE_CLIENT_ID to offer it.",
        ),
    });
    checks.push(match &c.smtp {
        Some(m) => check("ok", "Email is sending", format!("Through {}:{} ({}), from {}.", m.host, m.port, m.security, c.mail_from)),
        None => check("warn", "Email isn't sending", "Without SMTP_HOST, verification and password reset emails are only recorded below. See docs/OPERATIONS.md."),
    });
    checks.push(if c.public_url.starts_with("https://") {
        check("ok", "Site address uses HTTPS", c.public_url.clone())
    } else {
        check(
            if c.dev_mode { "warn" } else { "bad" },
            "Site address isn't HTTPS",
            format!("PUBLIC_URL is {}. Links in emails use it.", c.public_url),
        )
    });
    checks.push(match &c.turn_secret {
        Some(t) if t.len() >= 32 && !t.contains("change-me") => {
            check("ok", "Call server is protected", "TURN_SECRET is long and not the default.")
        }
        Some(_) => check("warn", "Call server secret is the default", "Anyone who knows TURN_SECRET can send traffic through your call server. Set it to the output of `openssl rand -hex 32`."),
        None => check("warn", "Calls may not connect", "TURN_SECRET is empty, so calls fail on many mobile and office networks."),
    });
    let (level, title, detail) = backups::Status::read().describe(chrono::Utc::now().timestamp());
    checks.push(check(level, title, detail));
    checks.push(if c.admin_emails.is_empty() {
        check(
            "warn",
            "No admin emails configured",
            "ADMIN_EMAILS is empty. Existing admins can still promote people.",
        )
    } else {
        check(
            "ok",
            "Admin emails need verifying",
            format!(
                "{} address(es) in ADMIN_EMAILS become admins only after confirming their email.",
                c.admin_emails.len()
            ),
        )
    });
    checks.push(if c.cors_origins.is_empty() {
        check(
            "ok",
            "API answers this site only",
            "No CORS_ORIGINS: other websites can't call the API from a browser.",
        )
    } else {
        check(
            "warn",
            "Other sites may call the API",
            format!("CORS_ORIGINS allows: {}.", c.cors_origins.join(", ")),
        )
    });

    let admins = sqlx::query_as::<_, AdminRow>(
        "SELECT u.id, u.username::text AS username, u.email::text AS email, u.email_verified_at IS NOT NULL AS email_verified, \
           EXISTS (SELECT 1 FROM second_steps t WHERE t.user_id = u.id) AS second_step, \
           (SELECT max(last_seen) FROM sessions se WHERE se.user_id = u.id) AS last_seen \
         FROM users u WHERE u.role = 'admin' ORDER BY u.created_at",
    )
    .fetch_all(&s.db)
    .await?;
    let without = admins.iter().filter(|a| !a.second_step).count();
    checks.push(if without == 0 {
        check("ok", "Admins sign in with two steps", "Every admin needs a code from their phone as well.")
    } else {
        check(
            "warn",
            "Some admins sign in with one step",
            format!("{without} of {} admin(s) can get in with a password alone. Each can turn on the second step in Settings > Sign-in details.", admins.len()),
        )
    });
    let n: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM users WHERE email IS NOT NULL AND email_verified_at IS NULL), \
                (SELECT count(*) FROM users WHERE email_verified_at IS NOT NULL), \
                (SELECT count(*) FROM users WHERE google_sub IS NOT NULL), \
                (SELECT count(*) FROM sessions WHERE revoked_at IS NULL AND last_seen > now() - interval '1 day'), \
                (SELECT count(*) FROM users WHERE status = 'banned')",
    )
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({
        "checks": checks,
        "providers": {
            "google": if c.google_client_id.is_some() { "live" } else if c.dev_mode { "simulated" } else { "off" },
            "email": if c.smtp.is_some() { "smtp" } else { "recorded" },
            "sms": if c.dev_mode { "simulated" } else { "off" },
        },
        "counts": {
            "unverified": n.0, "verified": n.1, "google": n.2, "sessions_24h": n.3, "banned": n.4,
        },
        "admins": admins,
    })))
}

#[derive(Serialize, sqlx::FromRow)]
struct EmailRow {
    id: Uuid,
    to_email: String,
    kind: String,
    subject: String,
    body: String,
    status: String,
    error: String,
    created_at: DateTime<Utc>,
    username: Option<String>,
}

#[derive(Deserialize)]
struct EmailQuery {
    status: Option<String>,
}

/// The last 100 emails, newest first.
async fn emails(
    State(s): State<AppState>,
    _a: AdminUser,
    Query(q): Query<EmailQuery>,
) -> AppResult<Json<Vec<EmailRow>>> {
    let rows = sqlx::query_as::<_, EmailRow>(
        "SELECT e.id, e.to_email, e.kind, e.subject, e.body, e.status, e.error, e.created_at, u.username::text AS username \
         FROM email_outbox e LEFT JOIN users u ON u.id = e.user_id \
         WHERE ($1::text IS NULL OR e.status = $1) ORDER BY e.created_at DESC LIMIT 100",
    )
    .bind(q.status.filter(|s| !s.is_empty()))
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

/// Connects and logs in to the SMTP server without sending anything.
async fn test_email(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let Some(smtp) = &s.config.smtp else {
        return Ok(Json(
            json!({ "ok": false, "error": "No email provider set (SMTP_HOST is empty)" }),
        ));
    };
    Ok(Json(match mailer::test_connection(smtp).await {
        Ok(()) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": e }),
    }))
}

/// For support: someone proved their address another way.
async fn verify_email(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let n = sqlx::query("UPDATE users SET email_verified_at = now() WHERE id = $1 AND email IS NOT NULL AND email_verified_at IS NULL")
        .bind(id)
        .execute(&s.db)
        .await?
        .rows_affected();
    if n == 0 {
        return Err(AppError::BadRequest(
            "No unverified email on this account".into(),
        ));
    }
    audit(&s, admin.id, "verify_email", "user", id, "").await?;
    crate::routes::auth::promote_listed_admin(&s, id).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Emails the person a reset link. The admin never sees the link (outside test mode).
async fn password_reset(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let row: Option<(Option<String>, String)> =
        sqlx::query_as("SELECT email::text, display_name FROM users WHERE id = $1")
            .bind(id)
            .fetch_optional(&s.db)
            .await?;
    let Some((Some(email), name)) = row else {
        return Err(AppError::BadRequest(
            "This account has no email address".into(),
        ));
    };
    if s.config.smtp.is_none() && !s.config.dev_mode {
        return Err(AppError::BadRequest(
            "Set up an email provider first (SMTP_HOST)".into(),
        ));
    }
    let token = mailer::issue_token(&s, Purpose::Reset, id, &email).await?;
    let link = format!("{}/reset-password?token={token}", s.config.public_url);
    let mail = mailer::RESET.to(lang::of(&s, id).await);
    let dev_link = mailer::send(&s, Some(id), &email, &name, &mail, &link).await?;
    audit(&s, admin.id, "send_password_reset", "user", id, "").await?;
    Ok(Json(json!({ "sent": true, "dev_link": dev_link })))
}
