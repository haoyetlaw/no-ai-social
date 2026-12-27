//! The minimum age. People give their birthday when they sign up; accounts that don't have one yet
//! (made with Google or a phone number, or before the app asked) are asked when they open the app.
use axum::{
    extract::{Path, State},
    routing::post,
    Json, Router,
};
use chrono::{Datelike, NaiveDate, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AdminUser, AuthUser},
    error::{AppError, AppResult},
    hub::{self, Ended},
    ratelimit,
    routes::admin::audit,
    state::AppState,
};

/// Also in the terms and the privacy policy (web/src/legal).
pub const MIN_AGE: i32 = 13;
/// Under this age, a parent or guardian has to agree (Malaysia's data protection rules).
const ADULT_AGE: i32 = 18;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me/birthday", post(set))
        .route("/admin/users/{id}/clear-birthday", post(clear))
}

fn age_on(born: NaiveDate, today: NaiveDate) -> i32 {
    let had_birthday = (today.month(), today.day()) >= (born.month(), born.day());
    today.year() - born.year() - i32::from(!had_birthday)
}

fn age(born: NaiveDate) -> i32 {
    age_on(born, Utc::now().date_naive())
}

/// Needs a parent or guardian to agree.
pub fn is_minor(born: NaiveDate) -> bool {
    age(born) < ADULT_AGE
}

fn too_young() -> AppError {
    AppError::Forbidden(format!(
        "You need to be at least {MIN_AGE} to use Human. If that birthday was a mistake, contact support"
    ))
}

/// Checks a birthday as typed, except whether the person is old enough.
fn plausible(born: NaiveDate) -> AppResult<()> {
    if !(0..=120).contains(&age(born)) || born > Utc::now().date_naive() {
        return Err(AppError::BadRequest("Check your birthday".into()));
    }
    Ok(())
}

fn guardian(born: NaiveDate, agreed: bool) -> AppResult<()> {
    if is_minor(born) && !agreed {
        return Err(AppError::BadRequest(
            "You're under 18, so a parent or guardian needs to agree first".into(),
        ));
    }
    Ok(())
}

/// For new accounts: nothing is saved about someone who is too young.
pub fn check_new(born: NaiveDate, guardian_ok: bool) -> AppResult<()> {
    plausible(born)?;
    if age(born) < MIN_AGE {
        return Err(too_young());
    }
    guardian(born, guardian_ok)
}

/// Every way of signing in asks this first.
pub async fn ensure_old_enough(s: &AppState, id: Uuid) -> AppResult<()> {
    let born: Option<NaiveDate> = sqlx::query_scalar("SELECT birth_date FROM users WHERE id = $1")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    if born.is_some_and(|b| age(b) < MIN_AGE) {
        return Err(too_young());
    }
    Ok(())
}

#[derive(Deserialize)]
struct Birthday {
    birth_date: NaiveDate,
    #[serde(default)]
    guardian_ok: bool,
}

/// Saves the birthday of an account that has none. It can't be changed afterwards, or someone
/// told they're too young could just try again.
async fn set(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Birthday>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("birthday:{}", user.id), 20, 3600).await?;
    plausible(b.birth_date)?;
    let young = age(b.birth_date) < MIN_AGE;
    if young && user.role == "admin" {
        return Err(AppError::BadRequest(
            "Check the year: that would lock an admin account".into(),
        ));
    }
    if !young {
        guardian(b.birth_date, b.guardian_ok)?;
    }
    let saved = sqlx::query(
        "UPDATE users SET birth_date = $2, too_young_at = CASE WHEN $3 THEN now() END, \
           guardian_ok_at = CASE WHEN $4 THEN now() END \
         WHERE id = $1 AND birth_date IS NULL",
    )
    .bind(user.id)
    .bind(b.birth_date)
    .bind(young)
    .bind(!young && is_minor(b.birth_date))
    .execute(&s.db)
    .await?
    .rows_affected();
    if saved == 0 {
        return Err(AppError::BadRequest(
            "Your birthday is already saved. Contact support to correct it".into(),
        ));
    }
    if young {
        sqlx::query(
            "UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
        )
        .bind(user.id)
        .execute(&s.db)
        .await?;
        hub::close(&s, user.id, Ended::All).await;
        return Err(too_young());
    }
    Ok(Json(json!({ "ok": true })))
}

/// For support, when someone mistyped it: the app asks them again.
async fn clear(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let n = sqlx::query(
        "UPDATE users SET birth_date = NULL, too_young_at = NULL, guardian_ok_at = NULL \
         WHERE id = $1 AND birth_date IS NOT NULL",
    )
    .bind(id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::BadRequest(
            "This account has no birthday saved".into(),
        ));
    }
    audit(&s, admin.id, "clear_birthday", "user", id, "").await?;
    Ok(Json(json!({ "ok": true })))
}

/// Deletes accounts that were locked for age 30 days ago and are still too young.
pub async fn sweep(s: &AppState) -> AppResult<u64> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM users WHERE too_young_at < now() - interval '30 days' \
           AND birth_date > current_date - make_interval(years => $1) AND role <> 'admin' LIMIT 200",
    )
    .bind(MIN_AGE)
    .fetch_all(&s.db)
    .await?;
    crate::accounts::delete(s, &ids).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }

    #[test]
    fn age_changes_on_the_birthday() {
        let born = day(2013, 6, 15);
        assert_eq!(age_on(born, day(2026, 6, 14)), 12);
        assert_eq!(age_on(born, day(2026, 6, 15)), 13);
        // Born on 29 February: a year older on 1 March in other years.
        assert_eq!(age_on(day(2012, 2, 29), day(2025, 2, 28)), 12);
        assert_eq!(age_on(day(2012, 2, 29), day(2025, 3, 1)), 13);
    }

    #[test]
    fn new_accounts_are_checked() {
        let today = Utc::now().date_naive();
        let years_ago = |n: i32| day(today.year() - n, 1, 1);
        assert!(check_new(years_ago(30), false).is_ok());
        assert!(check_new(years_ago(11), true).is_err());
        assert!(check_new(years_ago(15), false).is_err());
        assert!(check_new(years_ago(15), true).is_ok());
        assert!(check_new(years_ago(200), true).is_err());
        assert!(check_new(day(today.year() + 1, 1, 1), true).is_err());
    }
}
