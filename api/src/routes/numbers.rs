//! How posts are doing, for their author alone.
//!
//! A view is one person seeing a post on one day. People are counted without keeping who they
//! were: each post has a Redis HyperLogLog a day, which can say how many different people were
//! added to it but not list them, and what's added is a keyed hash rather than an account. Only
//! the totals reach the database, a few seconds later and many at a time, so watching and
//! scrolling cost it nothing but one small check.
use std::collections::HashMap;

use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{Days, NaiveDate, Utc};
use ring::hmac;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content,
    error::{AppError, AppResult},
    guard, ratelimit,
    state::AppState,
};

/// The migration that began counting views.
const COUNTING_SINCE: i64 = 190;
const MAX_AT_ONCE: usize = 100;
/// Posts listed on the numbers page, most seen first.
const TOP: i64 = 20;
/// Counters outlive their day by enough to survive a slow database.
const KEEP_SECONDS: i64 = 3 * 86_400;
/// Counters that changed since they were last stored.
const CHANGED: &str = "views:changed";
const STORE_AT_ONCE: usize = 500;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/views", post(count_views))
        .route("/me/numbers", get(mine))
        .route("/posts/{id}/numbers", get(of_post))
}

#[derive(Deserialize)]
struct Seen {
    /// Posts that were on screen long enough.
    #[serde(default)]
    seen: Vec<Uuid>,
    /// Videos watched to the end.
    #[serde(default)]
    finished: Vec<Uuid>,
}

/// What stands for a person in one post's counter on one day. It differs for every post and day,
/// so counters can't be compared to follow someone around.
fn stand_in(secret: &str, counter: &str, person: Uuid) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    let mut c = hmac::Context::with_key(&key);
    c.update(b"views\0");
    c.update(counter.as_bytes());
    c.update(person.as_bytes());
    c.sign().as_ref()[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

async fn count_views(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Seen>,
) -> AppResult<Json<Value>> {
    if b.seen.len() + b.finished.len() > MAX_AT_ONCE {
        return Err(AppError::BadRequest("That's too many posts at once".into()));
    }
    ratelimit::check(&s, &format!("views:{}", user.id), 1200, 3600).await?;
    let ids: Vec<Uuid> = b.seen.iter().chain(&b.finished).copied().collect();
    // Only what they can see counts, and their own posts don't.
    let real: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT p.id FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE p.id = ANY($1) AND p.status = 'active' AND p.author_id <> $2 AND {}",
        content::visible_author("$2")
    )))
    .bind(&ids)
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    if real.is_empty() {
        return Ok(Json(json!({ "ok": true })));
    }
    let day = Utc::now().date_naive();
    let mut pipe = redis::pipe();
    for id in &real {
        let counter = format!("{day}:{id}");
        let who = stand_in(&s.config.jwt_secret, &counter, user.id);
        // Whoever finished it has seen it.
        for (kind, wanted) in [("seen", true), ("finished", b.finished.contains(id))] {
            if wanted {
                let key = format!("views:{kind}:{counter}");
                pipe.cmd("PFADD").arg(&key).arg(&who).ignore();
                pipe.expire(&key, KEEP_SECONDS).ignore();
            }
        }
        pipe.sadd(CHANGED, counter).ignore();
    }
    let mut r = s.redis.clone();
    // Without Redis, these views aren't counted.
    guard::optional(pipe.query_async::<()>(&mut r)).await;
    Ok(Json(json!({ "ok": true })))
}

/// Copies the counters that changed to the database. Runs every few seconds.
pub async fn store_views(s: &AppState) -> AppResult<()> {
    let mut r = s.redis.clone();
    loop {
        let mut take = redis::cmd("SPOP");
        take.arg(CHANGED).arg(STORE_AT_ONCE);
        let Some(changed) = guard::optional(take.query_async::<Vec<String>>(&mut r)).await else {
            return Ok(());
        };
        if changed.is_empty() {
            return Ok(());
        }
        if let Err(e) = store(s, &changed).await {
            // Another go next time.
            let mut back = redis::cmd("SADD");
            back.arg(CHANGED).arg(&changed);
            guard::optional(back.query_async::<()>(&mut r)).await;
            return Err(e);
        }
        if changed.len() < STORE_AT_ONCE {
            return Ok(());
        }
    }
}

fn parse_counter(c: &str) -> Option<(NaiveDate, Uuid)> {
    let (day, id) = c.split_once(':')?;
    Some((day.parse().ok()?, id.parse().ok()?))
}

async fn store(s: &AppState, changed: &[String]) -> AppResult<()> {
    let mut pipe = redis::pipe();
    let (mut days, mut ids) = (vec![], vec![]);
    for c in changed {
        let Some((day, id)) = parse_counter(c) else {
            continue;
        };
        days.push(day);
        ids.push(id);
        pipe.cmd("PFCOUNT").arg(format!("views:seen:{c}"));
        pipe.cmd("PFCOUNT").arg(format!("views:finished:{c}"));
    }
    let mut r = s.redis.clone();
    let counts: Vec<i32> = pipe
        .query_async(&mut r)
        .await
        .map_err(anyhow::Error::from)?;
    let views: Vec<i32> = counts.iter().step_by(2).copied().collect();
    let finished: Vec<i32> = counts.iter().skip(1).step_by(2).copied().collect();
    // The counts are close estimates, so they could come out a little lower than last time.
    sqlx::query(
        "INSERT INTO post_views (post_id, day, views, finished) \
         SELECT n.id, n.day, n.views, n.finished \
         FROM unnest($1::uuid[], $2::date[], $3::int[], $4::int[]) AS n(id, day, views, finished) \
         JOIN posts p ON p.id = n.id ORDER BY n.id, n.day \
         ON CONFLICT (post_id, day) DO UPDATE SET \
           views = GREATEST(post_views.views, excluded.views), \
           finished = GREATEST(post_views.finished, excluded.finished)",
    )
    .bind(&ids)
    .bind(&days)
    .bind(&views)
    .bind(&finished)
    .execute(&s.db)
    .await?;
    Ok(())
}

/// The first day views were counted here, so an older post's low number can be explained.
async fn counting_since(s: &AppState) -> AppResult<NaiveDate> {
    Ok(sqlx::query_scalar(
        "SELECT (installed_on AT TIME ZONE 'utc')::date FROM _sqlx_migrations WHERE version = $1",
    )
    .bind(COUNTING_SINCE)
    .fetch_one(&s.db)
    .await?)
}

/// Every day from `from` to today with its views, including the ones without any.
fn by_day(from: NaiveDate, views: &HashMap<NaiveDate, i64>) -> Vec<Value> {
    from.iter_days()
        .take_while(|d| *d <= Utc::now().date_naive())
        .map(|d| json!({ "day": d, "views": views.get(&d).copied().unwrap_or(0) }))
        .collect()
}

#[derive(Deserialize)]
struct Period {
    days: Option<u64>,
}

/// Your posts over the last 7, 28 or 90 days.
async fn mine(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<Period>,
) -> AppResult<Json<Value>> {
    let days = q.days.unwrap_or(28);
    if ![7, 28, 90].contains(&days) {
        return Err(AppError::BadRequest("Pick 7, 28 or 90 days".into()));
    }
    ratelimit::check(&s, &format!("numbers:{}", user.id), 300, 3600).await?;
    let from = Utc::now().date_naive() - Days::new(days - 1);
    let start = from.and_time(chrono::NaiveTime::MIN).and_utc();
    let views = sqlx::query_as::<_, (NaiveDate, i64)>(
        "SELECT v.day, sum(v.views) FROM posts p JOIN post_views v ON v.post_id = p.id \
         WHERE p.author_id = $1 AND p.status = 'active' AND v.day >= $2 GROUP BY v.day",
    )
    .bind(user.id)
    .bind(from)
    .fetch_all(&s.db);
    let rest = sqlx::query_as::<_, (i64, i64, i64)>(
        "SELECT (SELECT count(*) FROM posts p JOIN likes l ON l.post_id = p.id \
                 WHERE p.author_id = $1 AND p.status = 'active' AND l.created_at >= $2 AND l.user_id <> $1), \
                (SELECT count(*) FROM posts p JOIN comments c ON c.post_id = p.id \
                 WHERE p.author_id = $1 AND p.status = 'active' AND c.status = 'active' AND c.hidden = '' AND c.created_at >= $2 AND c.author_id <> $1), \
                (SELECT count(*) FROM follows WHERE followee_id = $1 AND status = 'accepted' AND created_at >= $2)",
    )
    .bind(user.id)
    .bind(start)
    .fetch_one(&s.db);
    let top = sqlx::query_as::<_, (Uuid, i64)>(
        "SELECT v.post_id, sum(v.views) FROM posts p JOIN post_views v ON v.post_id = p.id \
         WHERE p.author_id = $1 AND p.status = 'active' AND v.day >= $2 \
         GROUP BY v.post_id ORDER BY 2 DESC, v.post_id DESC LIMIT $3",
    )
    .bind(user.id)
    .bind(from)
    .bind(TOP)
    .fetch_all(&s.db);
    let (views, (likes, comments, followers), top) = tokio::try_join!(views, rest, top)?;
    let views: HashMap<NaiveDate, i64> = views.into_iter().collect();
    let seen: HashMap<Uuid, i64> = top.iter().copied().collect();
    let ids: Vec<Uuid> = top.iter().map(|t| t.0).collect();
    let posts = content::hydrate(&s, Some(user.id), &ids).await?;
    Ok(Json(json!({
        "counting_since": counting_since(&s).await?,
        "views": views.values().sum::<i64>(),
        "likes": likes,
        "comments": comments,
        "followers": followers,
        "days": by_day(from, &views),
        "posts": posts.iter().map(|p| json!({ "post": p, "views": seen.get(&p.id) })).collect::<Vec<_>>(),
    })))
}

/// One of your posts, since it was posted. The chart shows its last 28 days at most.
async fn of_post(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("numbers:{}", user.id), 300, 3600).await?;
    type Row = (NaiveDate, String, i32, i32, i32, i32, i64);
    let (posted, kind, likes, comments, reposts, shares, saves): Row = sqlx::query_as(
        "SELECT (p.created_at AT TIME ZONE 'utc')::date, p.kind, p.like_count, p.comment_count, p.repost_count, p.share_count, \
                (SELECT count(*) FROM saves v WHERE v.post_id = p.id) \
         FROM posts p WHERE p.id = $1 AND p.author_id = $2 AND p.status = 'active'",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That post isn't yours or is gone".into()))?;
    let rows: Vec<(NaiveDate, i32, i32)> =
        sqlx::query_as("SELECT day, views, finished FROM post_views WHERE post_id = $1")
            .bind(id)
            .fetch_all(&s.db)
            .await?;
    let views: i64 = rows.iter().map(|r| r.1 as i64).sum();
    let finished: i64 = rows.iter().map(|r| r.2 as i64).sum();
    let from = posted.max(Utc::now().date_naive() - Days::new(27));
    Ok(Json(json!({
        "counting_since": counting_since(&s).await?,
        "posted": posted,
        "kind": kind,
        "views": views,
        "finished": finished.min(views),
        "likes": likes, "comments": comments, "reposts": reposts, "shares": shares, "saves": saves,
        "days": by_day(from, &rows.iter().map(|r| (r.0, r.1 as i64)).collect()),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_person_looks_different_to_every_counter() {
        let (a, b) = (Uuid::now_v7(), Uuid::now_v7());
        assert_eq!(stand_in("s", "x", a), stand_in("s", "x", a));
        assert_ne!(stand_in("s", "x", a), stand_in("s", "x", b));
        assert_ne!(stand_in("s", "x", a), stand_in("s", "y", a));
        assert_ne!(stand_in("s", "x", a), stand_in("t", "x", a));
    }

    #[test]
    fn counters_name_their_day_and_post() {
        let id = Uuid::now_v7();
        let day = NaiveDate::from_ymd_opt(2026, 12, 27).unwrap();
        assert_eq!(parse_counter(&format!("{day}:{id}")), Some((day, id)));
        assert_eq!(parse_counter("junk"), None);
    }

    #[test]
    fn quiet_days_are_in_the_chart_too() {
        let today = Utc::now().date_naive();
        let from = today - Days::new(6);
        let days = by_day(from, &HashMap::from([(today, 4)]));
        assert_eq!(days.len(), 7);
        assert_eq!(days[0]["views"], 0);
        assert_eq!(days[6]["views"], 4);
    }
}
