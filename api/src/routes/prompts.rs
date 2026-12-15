//! The daily prompt: one question for everyone each day (UTC), answered live with the
//! in-app camera or typed by hand. Today's answers stay hidden until you post your own,
//! so nobody copies anybody. Admins can write the prompt for any day; other days use a
//! built-in list.

use axum::{
    extract::{Path, Query, State},
    routing::{get, put},
    Json, Router,
};
use chrono::{Datelike, NaiveDate, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AdminUser, AuthUser},
    content::{self, decode_cursor, encode_cursor},
    error::{AppError, AppResult},
    state::AppState,
};

const PAGE: i64 = 18;
const MAX_PROMPT: usize = 140;

/// Prompts that need a person: something seen, made, felt or done today.
const BUILT_IN: [&str; 42] = [
    "What's in front of you right now?",
    "Something you made with your hands",
    "The view from where you're sitting",
    "What did you eat today, and who made it?",
    "A small thing that made you smile",
    "Your shoes, wherever they are",
    "Write one sentence about today that only you could write",
    "Something old that you still use",
    "The last thing you fixed",
    "A sound you can hear right now. Describe it.",
    "Your hands, doing something",
    "The sky where you are",
    "Something you're learning",
    "A note to yourself one year ago",
    "Something handwritten",
    "Your desk, as it is",
    "A plant near you",
    "What are you reading?",
    "The best part of your morning",
    "Somewhere you walked today",
    "A word you'd like to use more",
    "Something that needs repairing",
    "A colour you keep noticing",
    "Your favourite mug or cup",
    "A shadow",
    "Someone you're grateful for (no names needed)",
    "Something you can see through a window",
    "What's making noise in your life lately?",
    "The oldest photo on your wall",
    "A tiny detail most people would miss",
    "What did you make today, even if it's small?",
    "A question you can't stop thinking about",
    "Something you'd show a friend visiting your town",
    "Your bag, or what's in your pocket",
    "A memory a smell gave you",
    "Something that's taking a long time",
    "A thing you'd save in a fire",
    "Light on a wall",
    "What did you do with your hands today?",
    "A promise you're keeping",
    "Something unfinished",
    "Your view at the end of the day",
];

/// The built-in prompt for a day (the same for everyone, cycling through the list).
pub fn built_in(day: NaiveDate) -> &'static str {
    BUILT_IN[(day.num_days_from_ce() as usize) % BUILT_IN.len()]
}

pub fn today() -> NaiveDate {
    Utc::now().date_naive()
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/prompt/today", get(today_prompt))
        .route("/prompt/days", get(recent_days))
        .route("/prompt/{day}/answers", get(answers))
        .route("/admin/prompts", get(admin_upcoming))
        .route("/admin/prompts/{day}", put(admin_set).delete(admin_clear))
}

pub async fn text_for(s: &AppState, day: NaiveDate) -> AppResult<String> {
    let custom: Option<String> =
        sqlx::query_scalar("SELECT text FROM daily_prompts WHERE day = $1")
            .bind(day)
            .fetch_optional(&s.db)
            .await?;
    Ok(custom.unwrap_or_else(|| built_in(day).to_string()))
}

async fn answered(s: &AppState, user: Uuid, day: NaiveDate) -> AppResult<Option<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT id FROM posts WHERE author_id = $1 AND prompt_day = $2 AND status = 'active'",
    )
    .bind(user)
    .bind(day)
    .fetch_optional(&s.db)
    .await?)
}

async fn answer_count(s: &AppState, day: NaiveDate) -> AppResult<i64> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE p.prompt_day = $1 AND p.status = 'active' AND u.status = 'active'",
    )
    .bind(day)
    .fetch_one(&s.db)
    .await?)
}

/// Days in a row (ending today, or yesterday if today isn't answered yet) with an answer.
pub fn streak(days: &[NaiveDate], today: NaiveDate) -> i64 {
    let mut expect = if days.first() == Some(&today) {
        today
    } else {
        today.pred_opt().unwrap_or(today)
    };
    let mut n = 0;
    for d in days {
        if *d == expect {
            n += 1;
            expect = expect.pred_opt().unwrap_or(expect);
        } else if *d < expect {
            break;
        }
    }
    n
}

async fn user_streak(s: &AppState, user: Uuid) -> AppResult<(i64, i64)> {
    let days: Vec<NaiveDate> = sqlx::query_scalar(
        "SELECT DISTINCT prompt_day FROM posts WHERE author_id = $1 AND prompt_day IS NOT NULL AND status = 'active' \
         ORDER BY prompt_day DESC LIMIT 400",
    )
    .bind(user)
    .fetch_all(&s.db)
    .await?;
    let total: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM posts WHERE author_id = $1 AND prompt_day IS NOT NULL AND status = 'active'",
    )
    .bind(user)
    .fetch_one(&s.db)
    .await?;
    Ok((streak(&days, today()), total))
}

async fn today_prompt(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let day = today();
    let mine = answered(&s, user.id, day).await?;
    let (streak, total) = user_streak(&s, user.id).await?;
    let ends = (day + chrono::Days::new(1))
        .and_hms_opt(0, 0, 0)
        .unwrap()
        .and_utc();
    Ok(Json(json!({
        "day": day,
        "text": text_for(&s, day).await?,
        "answered": mine.is_some(),
        "my_post_id": mine,
        "answer_count": answer_count(&s, day).await?,
        "streak": streak,
        "total_answers": total,
        "ends_at": ends,
    })))
}

#[derive(Serialize)]
struct DayRow {
    day: NaiveDate,
    text: String,
    answer_count: i64,
    answered: bool,
}

/// The last two weeks of prompts, newest first.
async fn recent_days(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Vec<DayRow>>> {
    let rows: Vec<(NaiveDate, Option<String>, i64, bool)> = sqlx::query_as(
        "SELECT d::date, dp.text, \
           (SELECT count(*) FROM posts p JOIN users u ON u.id = p.author_id \
             WHERE p.prompt_day = d::date AND p.status = 'active' AND u.status = 'active'), \
           EXISTS (SELECT 1 FROM posts p WHERE p.prompt_day = d::date AND p.author_id = $2 AND p.status = 'active') \
         FROM generate_series($1::date - 13, $1::date, interval '1 day') AS d \
         LEFT JOIN daily_prompts dp ON dp.day = d::date ORDER BY d DESC",
    )
    .bind(today())
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(
        rows.into_iter()
            .map(|(day, text, answer_count, answered)| DayRow {
                day,
                text: text.unwrap_or_else(|| built_in(day).to_string()),
                answer_count,
                answered,
            })
            .collect(),
    ))
}

#[derive(Deserialize)]
struct PageQ {
    cursor: Option<String>,
}

async fn answers(
    State(s): State<AppState>,
    user: AuthUser,
    Path(day): Path<NaiveDate>,
    Query(q): Query<PageQ>,
) -> AppResult<Json<Value>> {
    if day > today() {
        return Err(AppError::NotFound("That prompt hasn't happened yet".into()));
    }
    let count = answer_count(&s, day).await?;
    let text = text_for(&s, day).await?;
    if day == today() && answered(&s, user.id, day).await?.is_none() {
        return Ok(Json(json!({
            "day": day, "text": text, "answer_count": count,
            "locked": true, "items": [], "next_cursor": null,
        })));
    }
    let (ct, cid) = decode_cursor(q.cursor.as_deref())?;
    let rows: Vec<(Uuid, chrono::DateTime<Utc>)> = sqlx::query_as(
        "SELECT p.id, p.created_at FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE p.prompt_day = $1 AND p.status = 'active' AND u.status = 'active' \
           AND can_see($2, p.author_id) AND NOT is_blocked(p.author_id, $2) \
           AND (p.created_at, p.id) < ($3, $4) \
         ORDER BY p.created_at DESC, p.id DESC LIMIT $5",
    )
    .bind(day)
    .bind(user.id)
    .bind(ct)
    .bind(cid)
    .bind(PAGE)
    .fetch_all(&s.db)
    .await?;
    let next = (rows.len() as i64 == PAGE)
        .then(|| rows.last().map(|(id, t)| encode_cursor(*t, *id)))
        .flatten();
    let ids: Vec<Uuid> = rows.iter().map(|r| r.0).collect();
    let items = content::hydrate(&s, Some(user.id), &ids).await?;
    Ok(Json(json!({
        "day": day, "text": text, "answer_count": count,
        "locked": false, "items": items, "next_cursor": next,
    })))
}

async fn admin_upcoming(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let rows: Vec<(NaiveDate, Option<String>)> = sqlx::query_as(
        "SELECT d::date, dp.text FROM generate_series($1::date, $1::date + 13, interval '1 day') AS d \
         LEFT JOIN daily_prompts dp ON dp.day = d::date ORDER BY d",
    )
    .bind(today())
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!(rows
        .into_iter()
        .map(|(day, custom)| json!({
            "day": day,
            "text": custom.clone().unwrap_or_else(|| built_in(day).to_string()),
            "custom": custom.is_some(),
        }))
        .collect::<Vec<_>>())))
}

#[derive(Deserialize)]
struct SetPrompt {
    text: String,
}

async fn admin_set(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(day): Path<NaiveDate>,
    Json(b): Json<SetPrompt>,
) -> AppResult<Json<Value>> {
    let text = b.text.trim();
    if text.is_empty() || text.chars().count() > MAX_PROMPT {
        return Err(AppError::BadRequest(format!(
            "A prompt is 1 to {MAX_PROMPT} characters"
        )));
    }
    if day < today() {
        return Err(AppError::BadRequest("That day has passed".into()));
    }
    sqlx::query(
        "INSERT INTO daily_prompts (day, text, set_by) VALUES ($1, $2, $3) \
         ON CONFLICT (day) DO UPDATE SET text = EXCLUDED.text, set_by = EXCLUDED.set_by",
    )
    .bind(day)
    .bind(text)
    .bind(admin.id)
    .execute(&s.db)
    .await?;
    crate::routes::admin::audit(
        &s,
        admin.id,
        "set_prompt",
        "prompt",
        admin.id,
        &format!("{day}: {text}"),
    )
    .await?;
    Ok(Json(json!({ "day": day, "text": text, "custom": true })))
}

async fn admin_clear(
    State(s): State<AppState>,
    _a: AdminUser,
    Path(day): Path<NaiveDate>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM daily_prompts WHERE day = $1 AND day >= $2")
        .bind(day)
        .bind(today())
        .execute(&s.db)
        .await?;
    Ok(Json(
        json!({ "day": day, "text": built_in(day), "custom": false }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    #[test]
    fn streak_counts_days_in_a_row() {
        let t = d("2026-12-14");
        assert_eq!(streak(&[], t), 0);
        assert_eq!(
            streak(&[d("2026-12-14"), d("2026-12-13"), d("2026-12-12")], t),
            3
        );
        // Today not answered yet: yesterday's run still counts.
        assert_eq!(
            streak(&[d("2026-12-13"), d("2026-12-12"), d("2026-12-10")], t),
            2
        );
        assert_eq!(streak(&[d("2026-12-11")], t), 0);
    }

    #[test]
    fn built_in_is_stable() {
        assert_eq!(built_in(d("2026-12-14")), built_in(d("2026-12-14")));
        assert_ne!(built_in(d("2026-12-14")), built_in(d("2026-12-15")));
    }
}
