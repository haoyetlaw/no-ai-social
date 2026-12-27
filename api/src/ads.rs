//! Ad placement.
//!
//! Each login session gets its own counter per surface (home feed, reels). The first ad
//! comes after a few posts, never first. After that, one ad appears every 20 to 50 posts,
//! picked at random each time. Logging in again starts a new session, so the pattern restarts.
use axum::{
    extract::{Path, State},
    routing::post,
    Json, Router,
};
use chrono::{DateTime, Utc};
use rand::Rng;
use serde::Serialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser, content::PostView, error::AppResult, guard, routes::posts::FeedItem,
    state::AppState,
};

pub const FIRST_AD_MIN: u32 = 3;
pub const FIRST_AD_MAX: u32 = 6;
pub const GAP_MIN: u32 = 20;
pub const GAP_MAX: u32 = 50;
const STATE_TTL_SECS: i64 = 7 * 24 * 3600;

#[derive(Serialize, Clone, sqlx::FromRow)]
pub struct AdView {
    pub id: Uuid,
    pub advertiser: String,
    pub headline: String,
    pub body: String,
    pub media_url: Option<String>,
    pub media_type: String,
    pub cta_label: String,
    pub cta_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<DateTime<Utc>>,
}

/// Where ads go in the next `organic` items, given how many this session has already seen.
/// Returns the new served count, the next ad position, and the indexes (0-based, into this
/// page) after which an ad goes.
pub fn plan(
    served: u32,
    next_at: Option<u32>,
    organic: usize,
    rng: &mut impl Rng,
) -> (u32, u32, Vec<usize>) {
    let mut served = served;
    let mut next_at = next_at.unwrap_or_else(|| rng.gen_range(FIRST_AD_MIN..=FIRST_AD_MAX));
    let mut after = vec![];
    for i in 0..organic {
        served += 1;
        if served >= next_at {
            after.push(i);
            next_at = served + rng.gen_range(GAP_MIN..=GAP_MAX);
        }
    }
    (served, next_at, after)
}

/// Mixes ads into a page of posts for this session. If that fails, the feed just has no ads.
pub async fn mix(
    s: &AppState,
    user: &AuthUser,
    surface: &str,
    posts: Vec<PostView>,
) -> Vec<FeedItem> {
    let (after, ads) = match pick(s, user, surface, posts.len()).await {
        Ok(x) => x,
        Err(e) => {
            tracing::warn!("no ads in this page: {e}");
            (vec![], vec![])
        }
    };
    let mut items = Vec::with_capacity(posts.len() + ads.len());
    let mut ad_iter = ads.into_iter();
    for (i, post) in posts.into_iter().enumerate() {
        items.push(FeedItem::Post {
            post: Box::new(post),
        });
        if after.contains(&i) {
            if let Some(ad) = ad_iter.next() {
                items.push(FeedItem::Ad { ad });
            }
        }
    }
    items
}

/// Which ads this session sees next, and after which of the page's posts.
async fn pick(
    s: &AppState,
    user: &AuthUser,
    surface: &str,
    organic: usize,
) -> AppResult<(Vec<usize>, Vec<AdView>)> {
    let key = format!("ads:{}:{surface}", user.sid);
    let mut r = s.redis.clone();
    let mut read = redis::pipe();
    read.hget(&key, "served").hget(&key, "next_at");
    // Without the pacing there's no telling how many ads they've seen, so they see none.
    let Some((served, next_at)) =
        guard::optional(read.query_async::<(Option<u32>, Option<u32>)>(&mut r)).await
    else {
        return Ok((vec![], vec![]));
    };
    let (served, next_at, after) = plan(
        served.unwrap_or(0),
        next_at,
        organic,
        &mut rand::thread_rng(),
    );
    let _: () = redis::pipe()
        .hset(&key, "served", served)
        .hset(&key, "next_at", next_at)
        .expire(&key, STATE_TTL_SECS)
        .query_async(&mut r)
        .await?;

    let ads: Vec<AdView> = if after.is_empty() {
        vec![]
    } else {
        sqlx::query_as(
            "SELECT id, advertiser, headline, body, media_url, media_type, cta_label, cta_url, NULL::timestamptz AS created_at \
             FROM ads WHERE active AND $1 = ANY(surfaces) ORDER BY random() LIMIT $2",
        )
        .bind(surface)
        .bind(after.len() as i64)
        .fetch_all(&s.db)
        .await?
    };

    Ok((after, ads))
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/ads/{id}/impression", post(impression))
        .route("/ads/{id}/click", post(click))
}

/// Whether this session hasn't done this with this ad before.
async fn first_time(s: &AppState, what: &str, user: &AuthUser, ad: Uuid) -> AppResult<bool> {
    let mut r = s.redis.clone();
    let set: Option<String> = redis::cmd("SET")
        .arg(format!("{what}:{}:{ad}", user.sid))
        .arg(1)
        .arg("NX")
        .arg("EX")
        .arg(STATE_TTL_SECS)
        .query_async(&mut r)
        .await?;
    Ok(set.is_some())
}

/// Counts each ad once per session, however often it scrolls past.
async fn impression(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    if first_time(&s, "adseen", &user, id).await? {
        sqlx::query("UPDATE ads SET impressions = impressions + 1 WHERE id = $1")
            .bind(id)
            .execute(&s.db)
            .await?;
    }
    Ok(Json(json!({ "ok": true })))
}

/// Counts each person's click once per session too, so tapping again can't run up the number.
async fn click(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    if first_time(&s, "adclick", &user, id).await? {
        sqlx::query("UPDATE ads SET clicks = clicks + 1 WHERE id = $1")
            .bind(id)
            .execute(&s.db)
            .await?;
    }
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, SeedableRng};

    #[test]
    fn first_ad_is_never_first_and_comes_early() {
        for seed in 0..500 {
            let mut rng = StdRng::seed_from_u64(seed);
            let (_, _, after) = plan(0, None, 10, &mut rng);
            let first = after[0] + 1; // position counted from 1
            assert!(
                first >= FIRST_AD_MIN as usize && first <= FIRST_AD_MAX as usize,
                "first ad after {first}"
            );
        }
    }

    #[test]
    fn later_ads_are_20_to_50_apart_across_pages() {
        for seed in 0..200 {
            let mut rng = StdRng::seed_from_u64(seed);
            let (mut served, mut next) = (0u32, None);
            let mut positions = vec![];
            // Scroll 1,000 posts in pages of 18.
            for _ in 0..56 {
                let (s2, n2, after) = plan(served, next, 18, &mut rng);
                positions.extend(after.iter().map(|i| served + *i as u32 + 1));
                served = s2;
                next = Some(n2);
            }
            for w in positions.windows(2) {
                let gap = w[1] - w[0];
                assert!((GAP_MIN..=GAP_MAX).contains(&gap), "gap {gap}");
            }
            assert!(positions.len() >= 1000 / 51);
        }
    }
}
