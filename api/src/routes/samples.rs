//! "Add sample content" on the admin dashboard: a batch of photo posts, long videos, shorts
//! and words posts from a handful of sample accounts, so there's plenty to scroll, watch and
//! tap while trying the app.
//!
//! The media worker draws every picture and video (nothing is downloaded) and converts it like
//! a real upload. Sample accounts use `@test.com` emails, so "Delete test accounts" on the
//! Site tab removes them and everything they posted.
use std::{sync::Mutex, time::Duration};

use axum::{extract::State, routing::get, Json, Router};
use chrono::{Duration as Span, Utc};
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AdminUser,
    content,
    error::{AppError, AppResult},
    routes::admin::audit,
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new().route("/admin/samples", get(status).post(start))
}

/// (username, display name, bio)
const CREATORS: &[(&str, &str, &str)] = &[
    (
        "maya_makes",
        "Maya Okafor",
        "Fixing old radios and drawing what I fix.",
    ),
    ("tomas_walks", "Tomás Ruiz", "Long walks, longer videos."),
    (
        "lin_paints",
        "Lin Chen",
        "Gouache, sketchbooks, too many brushes.",
    ),
    (
        "sam_cooks",
        "Sam Patel",
        "Home cooking for two. Mostly dal.",
    ),
    (
        "ines_shoots",
        "Inês Costa",
        "Film and phone photos of the coast.",
    ),
    (
        "noah_builds",
        "Noah Becker",
        "Woodworking in a very small shed.",
    ),
    (
        "aiko_climbs",
        "Aiko Tanaka",
        "Bouldering, trail running, early mornings.",
    ),
    (
        "leo_plays",
        "Leo Martin",
        "Guitar, piano, and the neighbours' patience.",
    ),
];

const PHOTO_CAPTIONS: &[&str] = &[
    "Evening light from the hill behind the house. #sunset #outside",
    "Caught this on the way home. No filter, just luck.",
    "The city never fully sleeps, and neither did I. #night #city",
    "Sketchbook page from this week. Shapes only, no plan. #sketchbook",
    "First proper hike of the season. Legs are not ready. #hiking",
    "Sea was calm enough to hear yourself think. #coast",
    "Tried a new palette today. Not sure about the green.",
    "Pines, fog, cold coffee. Perfect morning. #forest",
    "Went out for bread, came back with 40 photos.",
    "Ten minutes of sun between the clouds. Worth the wait.",
    "Cut paper collage from leftover scraps. #collage #handmade",
    "Rooftop view. Took the stairs, all nine floors.",
];

const CAROUSEL_CAPTIONS: &[&str] = &[
    "A few from the weekend, swipe for the best one →",
    "Three tries at the same view. Which one wins?",
    "Photo dump from the trip. #travel",
    "Process, start to finish. #process",
];

const VIDEO_TITLES: &[&str] = &[
    "How I fixed my grandmother's radio",
    "A slow walk through the old town",
    "Painting a sky in gouache, real time",
    "Weeknight dal, start to finish",
    "Building a stool from one plank",
    "Morning trail run, no talking",
    "Learning a song in one evening",
    "What's in my camera bag (it's not much)",
    "Sharpening chisels properly",
    "Ten minutes of rain on the window",
    "Sketching strangers on the train",
    "My first time bouldering outdoors",
];

const SHORT_TITLES: &[&str] = &[
    "Wait for the drop",
    "Coffee pour, slowed down",
    "One take, no cuts",
    "Today's view",
    "Tiny shed, big plans",
    "Brush test",
    "Trail check",
    "Chord of the day",
    "Watch the colours",
    "Five second lunch",
    "Quiet morning",
    "Practice, day 31",
];

const WORDS: &[&str] = &[
    "Unpopular opinion: the best part of a hike is the sandwich at the top.",
    "Spent an hour fixing a lamp that needed a new fuse. I am choosing to call that a learning experience.",
    "If you're reading this, drink some water and stretch your neck.",
    "Finished a sketchbook today. 96 pages, maybe 4 good ones. That's the deal.",
    "Does anyone else rehearse phone calls in the shower or is that just me",
    "Small win: cooked dinner every night this week. Nothing fancy, all of it real.",
    "Reminder that nobody is watching your bad first attempts as closely as you are. Keep going.",
    "Question for the climbers: chalk ball or loose chalk? I need to settle an argument.",
    "Started learning a new song tonight. The neighbours have been very understanding.",
    "Rain all day. Made soup, read a book, called my mum. Ten out of ten.",
];

const COMMENTS: &[&str] = &[
    "This is lovely",
    "Love the colours here",
    "How long did this take?",
    "Saving this one",
    "Ok this made my morning",
    "The light!!",
    "Need a tutorial on this",
    "Wow",
    "So calm",
    "Same thing happened to me last week",
];

#[derive(Serialize, Clone)]
struct Status {
    running: bool,
    done: u32,
    total: u32,
    failed: u32,
    error: String,
}

static STATUS: Mutex<Status> = Mutex::new(Status {
    running: false,
    done: 0,
    total: 0,
    failed: 0,
    error: String::new(),
});

fn set(f: impl FnOnce(&mut Status)) {
    if let Ok(mut st) = STATUS.lock() {
        f(&mut st);
    }
}

fn snapshot() -> Status {
    STATUS.lock().map(|s| s.clone()).unwrap_or(Status {
        running: false,
        done: 0,
        total: 0,
        failed: 0,
        error: String::new(),
    })
}

async fn status(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let (accounts, posts): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM users WHERE email::text LIKE '%.sample@test.com'), \
                (SELECT count(*) FROM posts p JOIN users u ON u.id = p.author_id \
                 WHERE u.email::text LIKE '%.sample@test.com' AND p.status = 'active')",
    )
    .fetch_one(&s.db)
    .await?;
    Ok(Json(
        json!({ "progress": snapshot(), "accounts": accounts, "posts": posts }),
    ))
}

#[derive(Clone, Copy)]
enum Kind {
    Photo,
    Carousel,
    Video(u32),
    Short(u32),
    Words,
}

/// One batch: 20 photo posts (5 of them carousels), 8 long videos, 12 shorts and 8 words posts.
fn plan(rng: &mut StdRng) -> Vec<Kind> {
    let mut items = Vec::new();
    for i in 0..20 {
        items.push(if i % 4 == 3 {
            Kind::Carousel
        } else {
            Kind::Photo
        });
    }
    // One long enough (over 3 minutes) to get the smaller-quality versions too.
    for secs in [45, 60, 90, 35, 120, 75, 200, 50] {
        items.push(Kind::Video(secs));
    }
    for _ in 0..12 {
        items.push(Kind::Short(rng.gen_range(8..=30)));
    }
    for _ in 0..8 {
        items.push(Kind::Words);
    }
    items.shuffle(rng);
    items
}

async fn start(State(s): State<AppState>, AdminUser(admin): AdminUser) -> AppResult<Json<Value>> {
    {
        let mut st = STATUS
            .lock()
            .map_err(|_| AppError::Internal(anyhow::anyhow!("sample status lock")))?;
        if st.running {
            return Err(AppError::BadRequest(
                "Sample content is already being added".into(),
            ));
        }
        *st = Status {
            running: true,
            done: 0,
            total: 0,
            failed: 0,
            error: String::new(),
        };
    }
    audit(&s, admin.id, "add_sample_content", "site", Uuid::nil(), "").await?;
    tokio::spawn(async move {
        if let Err(e) = run(&s, admin.id).await {
            tracing::error!(error = %e, "adding sample content failed");
            set(|st| st.error = e.to_string());
        }
        set(|st| st.running = false);
    });
    Ok(Json(json!({ "progress": snapshot() })))
}

#[derive(Deserialize)]
struct Made {
    #[serde(default)]
    media_type: String,
    url: String,
    thumb_url: Option<String>,
    width: Option<i32>,
    height: Option<i32>,
    duration_ms: Option<i32>,
    #[serde(default)]
    variants: Value,
}

async fn make(s: &AppState, body: Value) -> anyhow::Result<Made> {
    let res = s
        .http
        .post(format!("{}/samples/make", s.config.worker_url))
        .json(&body)
        .timeout(Duration::from_secs(1800))
        .send()
        .await?;
    if !res.status().is_success() {
        let text = res.text().await.unwrap_or_default();
        anyhow::bail!("worker: {}", text.chars().take(300).collect::<String>());
    }
    Ok(res.json().await?)
}

/// Finds or makes the sample accounts, and has the admin who asked follow them.
async fn creators(s: &AppState, admin: Uuid) -> anyhow::Result<Vec<Uuid>> {
    let mut ids = Vec::new();
    for (i, (username, name, bio)) in CREATORS.iter().enumerate() {
        let email = format!("{username}.sample@test.com");
        let existing: Option<Uuid> = sqlx::query_scalar("SELECT id FROM users WHERE email = $1")
            .bind(&email)
            .fetch_optional(&s.db)
            .await?;
        let id = match existing {
            Some(id) => id,
            None => {
                let initials: String = name
                    .split_whitespace()
                    .filter_map(|w| w.chars().next())
                    .collect();
                let avatar = make(s, json!({ "kind": "avatar", "seed": i, "title": initials }))
                    .await
                    .ok()
                    .map(|m| m.url);
                let id = Uuid::now_v7();
                // A username someone already took gets a number on the end.
                let taken: bool =
                    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE username = $1)")
                        .bind(username)
                        .fetch_one(&s.db)
                        .await?;
                let username = if taken {
                    format!("{username}_{}", rand::random::<u16>() % 1000)
                } else {
                    username.to_string()
                };
                sqlx::query(
                    "INSERT INTO users (id, username, display_name, bio, avatar_url, email, email_verified_at, created_at) \
                     VALUES ($1, $2, $3, $4, $5, $6, now(), now() - interval '30 days')",
                )
                .bind(id)
                .bind(&username)
                .bind(name)
                .bind(format!("{bio} (Sample account)"))
                .bind(avatar)
                .bind(&email)
                .execute(&s.db)
                .await?;
                id
            }
        };
        if id != admin {
            sqlx::query(
                "INSERT INTO follows (follower_id, followee_id, status) VALUES ($1, $2, 'accepted') ON CONFLICT DO NOTHING",
            )
            .bind(admin)
            .bind(id)
            .execute(&s.db)
            .await?;
        }
        ids.push(id);
    }
    Ok(ids)
}

async fn add_media(s: &AppState, owner: Uuid, m: &Made) -> anyhow::Result<Uuid> {
    let id = Uuid::now_v7();
    let variants = if m.variants.is_array() {
        m.variants.clone()
    } else {
        json!([])
    };
    sqlx::query(
        "INSERT INTO media (id, owner_id, media_type, url, thumb_url, width, height, duration_ms, variants) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
    )
    .bind(id)
    .bind(owner)
    .bind(&m.media_type)
    .bind(&m.url)
    .bind(&m.thumb_url)
    .bind(m.width)
    .bind(m.height)
    .bind(m.duration_ms)
    .bind(sqlx::types::Json(variants))
    .execute(&s.db)
    .await?;
    Ok(id)
}

async fn run(s: &AppState, admin: Uuid) -> anyhow::Result<()> {
    let mut rng = StdRng::from_entropy();
    let items = plan(&mut rng);
    set(|st| st.total = items.len() as u32);
    let people = creators(s, admin).await?;
    let now = Utc::now();
    for kind in items {
        let author = *people.choose(&mut rng).unwrap_or(&admin);
        // Spread over the last two days, so they're all "new" on Home.
        let at = now - Span::minutes(rng.gen_range(5..48 * 60));
        let seed: u32 = rng.gen();
        let result = post_one(s, &mut rng, author, kind, seed, at, &people).await;
        set(|st| match result {
            Ok(()) => st.done += 1,
            Err(ref e) => {
                st.failed += 1;
                st.error = e.to_string();
            }
        });
        if let Err(e) = result {
            tracing::warn!(error = %e, "a sample post failed");
        }
    }
    Ok(())
}

async fn post_one(
    s: &AppState,
    rng: &mut StdRng,
    author: Uuid,
    kind: Kind,
    seed: u32,
    at: chrono::DateTime<Utc>,
    people: &[Uuid],
) -> anyhow::Result<()> {
    let handle: String = sqlx::query_scalar("SELECT username::text FROM users WHERE id = $1")
        .bind(author)
        .fetch_one(&s.db)
        .await?;
    let pick = |rng: &mut StdRng, list: &[&str]| list[rng.gen_range(0..list.len())].to_string();
    let (post_kind, title, caption, media) = match kind {
        Kind::Photo => {
            let m = make(s, json!({ "kind": "photo", "seed": seed })).await?;
            ("photo", String::new(), pick(rng, PHOTO_CAPTIONS), vec![m])
        }
        Kind::Carousel => {
            let mut list = Vec::new();
            for k in 0..rng.gen_range(2..=4u32) {
                list.push(
                    make(
                        s,
                        json!({ "kind": "photo", "seed": seed.wrapping_add(k * 7919) }),
                    )
                    .await?,
                );
            }
            (
                "carousel",
                String::new(),
                pick(rng, CAROUSEL_CAPTIONS),
                list,
            )
        }
        Kind::Video(secs) => {
            let title = pick(rng, VIDEO_TITLES);
            let m = make(
                s,
                json!({ "kind": "video", "seed": seed, "title": title, "sub": format!("{handle} · sample video"), "seconds": secs }),
            )
            .await?;
            let caption = format!("{title}. Made for testing the player: seek, change speed, try full screen. #samples");
            ("video", title, caption, vec![m])
        }
        Kind::Short(secs) => {
            let title = pick(rng, SHORT_TITLES);
            let m = make(
                s,
                json!({ "kind": "short", "seed": seed, "title": title, "sub": format!("@{handle}"), "seconds": secs }),
            )
            .await?;
            ("reel", String::new(), format!("{title} #shorts"), vec![m])
        }
        Kind::Words => ("text", String::new(), pick(rng, WORDS), vec![]),
    };

    let mut media_ids = Vec::new();
    for m in &media {
        media_ids.push(add_media(s, author, m).await?);
    }
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "INSERT INTO posts (id, author_id, kind, caption, title, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$6)",
    )
    .bind(id)
    .bind(author)
    .bind(post_kind)
    .bind(&caption)
    .bind(&title)
    .bind(at)
    .execute(&mut *tx)
    .await?;
    for (i, m) in media_ids.iter().enumerate() {
        sqlx::query("INSERT INTO post_media (post_id, media_id, position) VALUES ($1,$2,$3)")
            .bind(id)
            .bind(m)
            .bind(i as i16)
            .execute(&mut *tx)
            .await?;
    }
    for tag in content::hashtags(&caption) {
        sqlx::query(
            "INSERT INTO post_hashtags (post_id, tag) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        )
        .bind(id)
        .bind(tag)
        .execute(&mut *tx)
        .await?;
    }
    // A little life: likes and a few comments from the other sample accounts.
    let others: Vec<Uuid> = people.iter().copied().filter(|p| *p != author).collect();
    let likers = rng.gen_range(0..=others.len());
    for who in others.choose_multiple(rng, likers) {
        sqlx::query("INSERT INTO likes (user_id, post_id, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
            .bind(who)
            .bind(id)
            .bind((at + Span::minutes(rng.gen_range(1..120))).min(Utc::now()))
            .execute(&mut *tx)
            .await?;
    }
    let commenters = rng.gen_range(0..=3usize.min(others.len()));
    let who_list: Vec<Uuid> = others.choose_multiple(rng, commenters).copied().collect();
    let lines: Vec<&str> = COMMENTS.choose_multiple(rng, commenters).copied().collect();
    for (who, line) in who_list.iter().zip(lines) {
        sqlx::query(
            "INSERT INTO comments (id, post_id, author_id, body, created_at) VALUES ($1,$2,$3,$4,$5)",
        )
        .bind(Uuid::now_v7())
        .bind(id)
        .bind(who)
        .bind(line)
        .bind((at + Span::minutes(rng.gen_range(1..180))).min(Utc::now()))
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "UPDATE posts SET like_count = (SELECT count(*) FROM likes WHERE post_id = $1), \
                          comment_count = (SELECT count(*) FROM comments WHERE post_id = $1) WHERE id = $1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
