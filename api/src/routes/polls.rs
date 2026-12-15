//! Polls on words posts. One vote per person, final once cast. Results stay hidden until
//! you vote (or the poll closes), so early numbers don't sway anyone.

use axum::{
    extract::{Path, State},
    routing::post,
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content::{self, PostView},
    error::{AppError, AppResult},
    ratelimit,
    state::AppState,
};

pub const MAX_OPTIONS: usize = 4;
const MAX_OPTION_LEN: usize = 60;
/// How long a poll can stay open, in hours.
pub const DURATIONS: [i64; 4] = [1, 24, 72, 168];

#[derive(Deserialize)]
pub struct PollInput {
    pub options: Vec<String>,
    #[serde(default = "default_hours")]
    pub hours: i64,
}

fn default_hours() -> i64 {
    24
}

pub fn router() -> axum::Router<AppState> {
    Router::new().route("/posts/{id}/vote", post(vote))
}

/// Checks a new poll and returns its cleaned options and closing time.
pub fn validate(p: &PollInput) -> AppResult<(Vec<String>, DateTime<Utc>)> {
    let options: Vec<String> = p.options.iter().map(|o| o.trim().to_string()).collect();
    if !(2..=MAX_OPTIONS).contains(&options.len()) {
        return Err(AppError::BadRequest(format!(
            "A poll has 2 to {MAX_OPTIONS} choices"
        )));
    }
    if options
        .iter()
        .any(|o| o.is_empty() || o.chars().count() > MAX_OPTION_LEN)
    {
        return Err(AppError::BadRequest(format!(
            "Each choice is 1 to {MAX_OPTION_LEN} characters"
        )));
    }
    let mut seen = options.iter().map(|o| o.to_lowercase()).collect::<Vec<_>>();
    seen.sort();
    seen.dedup();
    if seen.len() != options.len() {
        return Err(AppError::BadRequest("Each choice must be different".into()));
    }
    if !DURATIONS.contains(&p.hours) {
        return Err(AppError::BadRequest(
            "Polls run for 1 hour, 1 day, 3 days or 7 days".into(),
        ));
    }
    Ok((options, Utc::now() + chrono::Duration::hours(p.hours)))
}

#[derive(Deserialize)]
struct Vote {
    choice: i16,
}

async fn vote(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Vote>,
) -> AppResult<Json<PostView>> {
    ratelimit::check(&s, &format!("vote:{}", user.id), 120, 3600).await?;
    let p = content::one(&s, Some(user.id), id).await?;
    let poll = p
        .poll
        .as_ref()
        .ok_or_else(|| AppError::NotFound("That post has no poll".into()))?;
    if poll.closed {
        return Err(AppError::BadRequest("This poll has closed".into()));
    }
    if b.choice < 0 || b.choice as usize >= poll.options.len() {
        return Err(AppError::BadRequest("Pick one of the choices".into()));
    }
    let blocked: bool = sqlx::query_scalar("SELECT is_blocked($1, $2)")
        .bind(p.author.id)
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    if blocked {
        return Err(AppError::NotFound("That post isn't available".into()));
    }
    let n = sqlx::query(
        "INSERT INTO poll_votes (post_id, user_id, choice) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(user.id)
    .bind(b.choice)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::BadRequest("You've already voted".into()));
    }
    Ok(Json(content::one(&s, Some(user.id), id).await?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(opts: &[&str], hours: i64) -> PollInput {
        PollInput {
            options: opts.iter().map(|s| s.to_string()).collect(),
            hours,
        }
    }

    #[test]
    fn checks_polls() {
        assert!(validate(&p(&["Tea", "Coffee"], 24)).is_ok());
        assert!(validate(&p(&["Tea"], 24)).is_err());
        assert!(validate(&p(&["a", "b", "c", "d", "e"], 24)).is_err());
        assert!(validate(&p(&["Tea", "tea "], 24)).is_err());
        assert!(validate(&p(&["Tea", ""], 24)).is_err());
        assert!(validate(&p(&["Tea", "Coffee"], 5)).is_err());
    }
}
