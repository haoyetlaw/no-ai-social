//! The minimum age. People give their birthday when they sign up; accounts that don't have one yet
//! (made with Google or a phone number, or before the app asked) are asked when they open the app.
//! They also say where they live, because some countries set a higher age.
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
    routes::{admin::audit, calls},
    state::AppState,
};

/// Also in the terms and the privacy policy (web/src/legal).
pub const MIN_AGE: i32 = 13;
/// Countries whose rules for social media ask for more (as of 27 December 2026) and aren't only for
/// the biggest platforms, as far as we could find. Brazil, Gabon and Vietnam let parents open or link
/// a younger child's account; the app can't do that, so the higher age counts. When this list
/// changes, `lock_too_young` applies it to existing accounts, and the terms need the same change
/// (web/src/legal/terms.js). docs/LAUNCH.md has the sources and what's coming next.
const HIGHER_AGES: &[(&str, i32)] = &[
    ("AE", 15), // United Arab Emirates
    ("AU", 16), // Australia
    ("BR", 16), // Brazil
    ("GA", 16), // Gabon
    ("GR", 15), // Greece, from 1 January 2027
    ("ID", 16), // Indonesia
    ("TR", 15), // Turkey
    ("VN", 16), // Vietnam
];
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

fn min_age(country: Option<&str>) -> i32 {
    HIGHER_AGES
        .iter()
        .find(|(c, _)| Some(*c) == country)
        .map_or(MIN_AGE, |(_, age)| *age)
}

/// Fails when someone born then is too young for where they live.
fn old_enough(born: NaiveDate, country: Option<&str>) -> AppResult<()> {
    let min = min_age(country);
    if age(born) >= min {
        return Ok(());
    }
    Err(AppError::Forbidden(if min > MIN_AGE {
        format!("You need to be at least {min} to use Human in your country. If you made a mistake, contact support")
    } else {
        format!(
            "You need to be at least {min} to use Human. If you made a mistake, contact support"
        )
    }))
}

fn check_country(country: &str) -> AppResult<()> {
    if country.len() != 2 || !country.bytes().all(|b| b.is_ascii_uppercase()) {
        return Err(AppError::BadRequest("Choose your country".into()));
    }
    Ok(())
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
pub fn check_new(born: NaiveDate, country: &str, guardian_ok: bool) -> AppResult<()> {
    plausible(born)?;
    check_country(country)?;
    old_enough(born, Some(country))?;
    guardian(born, guardian_ok)
}

/// The settings an under-18 starts with: strangers can't see their posts, write to them or call
/// them. They can change these, except that "everyone" may never write or call (see `update_me`). Older people keep what they have.
pub async fn protect(db: &mut sqlx::PgConnection, id: Uuid) -> AppResult<()> {
    sqlx::query(
        "UPDATE users SET is_private = true, show_in_suggestions = false, comment_policy = 'followers', \
           dm_policy = CASE dm_policy WHEN 'everyone' THEN 'following' ELSE dm_policy END, \
           tag_policy = CASE tag_policy WHEN 'everyone' THEN 'following' ELSE tag_policy END, \
           mention_policy = CASE mention_policy WHEN 'everyone' THEN 'following' ELSE mention_policy END, \
           call_policy = CASE call_policy WHEN 'everyone' THEN 'following' ELSE call_policy END \
         WHERE id = $1 AND birth_date > current_date - interval '18 years'",
    )
    .bind(id)
    .execute(db)
    .await?;
    Ok(())
}

/// Whether this account belongs to someone under 18.
pub async fn under_18(s: &AppState, id: Uuid) -> AppResult<bool> {
    let born: Option<NaiveDate> = sqlx::query_scalar("SELECT birth_date FROM users WHERE id = $1")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    Ok(born.is_some_and(is_minor))
}

/// Every way of signing in asks this first.
pub async fn ensure_old_enough(s: &AppState, id: Uuid) -> AppResult<()> {
    let (born, country): (Option<NaiveDate>, Option<String>) =
        sqlx::query_as("SELECT birth_date, country FROM users WHERE id = $1")
            .bind(id)
            .fetch_one(&s.db)
            .await?;
    born.map_or(Ok(()), |b| old_enough(b, country.as_deref()))
}

#[derive(Deserialize)]
struct Birthday {
    birth_date: NaiveDate,
    #[serde(default)]
    country: String,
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
    check_country(&b.country)?;
    let refused = old_enough(b.birth_date, Some(&b.country));
    let young = refused.is_err();
    if young && user.role == "admin" {
        return Err(AppError::BadRequest(
            "Check the year: that would lock an admin account".into(),
        ));
    }
    if !young {
        guardian(b.birth_date, b.guardian_ok)?;
    }
    let mut tx = s.db.begin().await?;
    let saved = sqlx::query(
        "UPDATE users SET birth_date = $2, too_young_at = CASE WHEN $3 THEN now() END, \
           guardian_ok_at = CASE WHEN $4 THEN now() END, country = $5 \
         WHERE id = $1 AND birth_date IS NULL",
    )
    .bind(user.id)
    .bind(b.birth_date)
    .bind(young)
    .bind(!young && is_minor(b.birth_date))
    .bind(&b.country)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if saved == 0 {
        return Err(AppError::BadRequest(
            "Your birthday is already saved. Contact support to correct it".into(),
        ));
    }
    protect(&mut tx, user.id).await?;
    tx.commit().await?;
    if let Err(e) = refused {
        sign_out(&s, user.id).await?;
        return Err(e);
    }
    Ok(Json(json!({ "ok": true })))
}

async fn sign_out(s: &AppState, id: Uuid) -> AppResult<()> {
    sqlx::query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL")
        .bind(id)
        .execute(&s.db)
        .await?;
    calls::hang_up(s, id).await;
    hub::close(s, id, Ended::All).await;
    Ok(())
}

/// For support, when someone mistyped it: the app asks them again.
async fn clear(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let n = sqlx::query(
        "UPDATE users SET birth_date = NULL, country = NULL, too_young_at = NULL, guardian_ok_at = NULL \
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

/// Locks accounts that became too young because a country raised its age. They work again once
/// the person is old enough.
async fn lock_too_young(s: &AppState) -> AppResult<()> {
    let (countries, ages): (Vec<&str>, Vec<i32>) = HIGHER_AGES.iter().copied().unzip();
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "UPDATE users u SET too_young_at = now() FROM unnest($1::text[], $2::int[]) AS c(country, age) \
         WHERE u.country = c.country AND u.birth_date > current_date - make_interval(years => c.age) \
           AND u.too_young_at IS NULL AND u.role <> 'admin' RETURNING u.id",
    )
    .bind(countries)
    .bind(ages)
    .fetch_all(&s.db)
    .await?;
    for id in ids {
        sign_out(s, id).await?;
    }
    Ok(())
}

/// Deletes accounts of under-13s that were locked 30 days ago. Older people who are only too young
/// for their country stay locked instead, so their posts are still there when they're old enough.
pub async fn sweep(s: &AppState) -> AppResult<u64> {
    lock_too_young(s).await?;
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
        assert!(check_new(years_ago(30), "MY", false).is_ok());
        assert!(check_new(years_ago(11), "MY", true).is_err());
        assert!(check_new(years_ago(15), "MY", false).is_err());
        assert!(check_new(years_ago(15), "MY", true).is_ok());
        assert!(check_new(years_ago(200), "MY", true).is_err());
        assert!(check_new(day(today.year() + 1, 1, 1), "MY", true).is_err());
    }

    #[test]
    fn some_countries_ask_for_more() {
        let today = Utc::now().date_naive();
        let years_ago = |n: i32| day(today.year() - n, 1, 1);
        assert!(check_new(years_ago(14), "MY", true).is_ok());
        assert!(check_new(years_ago(14), "GR", true).is_err());
        assert!(check_new(years_ago(15), "GR", true).is_ok());
        assert!(check_new(years_ago(15), "AU", true).is_err());
        assert!(check_new(years_ago(16), "AU", true).is_ok());
        for bad in ["", "my", "MYS", "1A"] {
            assert!(check_new(years_ago(30), bad, true).is_err());
        }
        assert!(HIGHER_AGES.iter().all(|(_, age)| *age > MIN_AGE));
    }
}
