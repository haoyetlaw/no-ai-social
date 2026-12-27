//! Site-wide settings that admins control: an announcement banner and whether
//! new people can sign up.
use axum::{extract::State, routing::get, Json, Router};
use serde_json::{json, Value};

use crate::{
    error::{AppError, AppResult},
    state::AppState,
};

pub const KEYS: &[&str] = &["announcement", "signups_open", "auto_follow"];

pub fn router() -> Router<AppState> {
    Router::new().route("/site", get(public))
}

pub async fn get_all(s: &AppState) -> AppResult<Value> {
    let rows: Vec<(String, String)> = sqlx::query_as("SELECT key, value FROM site_settings")
        .fetch_all(&s.db)
        .await?;
    let mut m = serde_json::Map::new();
    m.insert("announcement".into(), json!(""));
    m.insert("signups_open".into(), json!(true));
    m.insert("auto_follow".into(), json!(""));
    for (k, v) in rows {
        if k == "signups_open" {
            m.insert(k, json!(v == "true"));
        } else {
            m.insert(k, json!(v));
        }
    }
    Ok(Value::Object(m))
}

/// What every visitor needs to know: the banner, and whether sign-up is open.
async fn public(State(s): State<AppState>) -> AppResult<Json<Value>> {
    let mut m = get_all(&s).await?;
    // Who runs the site, for the terms and the privacy policy.
    m["operator_name"] = json!(s.config.operator_name);
    m["contact_email"] = json!(s.config.contact_email);
    Ok(Json(m))
}

/// Stops new accounts while sign-ups are closed. Emails on the admin list
/// can always sign up, so admins can't lock themselves out.
pub async fn ensure_signups_open(s: &AppState, email: Option<&str>) -> AppResult<()> {
    if let Some(e) = email {
        if s.config.admin_emails.iter().any(|a| a == &e.to_lowercase()) {
            return Ok(());
        }
    }
    let open: Option<String> =
        sqlx::query_scalar("SELECT value FROM site_settings WHERE key = 'signups_open'")
            .fetch_optional(&s.db)
            .await?;
    if open.as_deref() == Some("false") {
        return Err(AppError::Forbidden(
            "Sign-ups are closed for now. Please try again later".into(),
        ));
    }
    Ok(())
}

async fn auto_follow_target(s: &AppState) -> AppResult<Option<uuid::Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT u.id FROM site_settings k JOIN users u ON u.username = k.value \
         WHERE k.key = 'auto_follow' AND k.value <> '' AND u.status = 'active'",
    )
    .fetch_optional(&s.db)
    .await?)
}

/// A new account starts by following the site's chosen account.
pub async fn auto_follow_new(s: &AppState, user: uuid::Uuid) -> AppResult<()> {
    if let Some(t) = auto_follow_target(s).await? {
        if t != user {
            sqlx::query(
                "INSERT INTO follows (follower_id, followee_id, status) VALUES ($1, $2, 'accepted') ON CONFLICT DO NOTHING",
            )
            .bind(user)
            .bind(t)
            .execute(&s.db)
            .await?;
        }
    }
    Ok(())
}

/// Makes every existing account follow the chosen account. Returns how many new follows.
pub async fn auto_follow_all(s: &AppState) -> AppResult<u64> {
    let Some(t) = auto_follow_target(s).await? else {
        return Ok(0);
    };
    Ok(sqlx::query(
        "INSERT INTO follows (follower_id, followee_id, status) SELECT id, $1, 'accepted' FROM users WHERE id <> $1 \
         ON CONFLICT (follower_id, followee_id) DO UPDATE SET status = 'accepted' WHERE follows.status <> 'accepted'",
    )
    .bind(t)
    .execute(&s.db)
    .await?
    .rows_affected())
}
