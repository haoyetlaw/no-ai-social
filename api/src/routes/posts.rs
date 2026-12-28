use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::routes::notifications::{notify, notify_followers, notify_mentions, retract, Target};
use crate::routes::{credits, decisions, media, polls, prompts, series};
use crate::{
    ads,
    auth::{AuthUser, MaybeUser},
    content::{self, decode_cursor, encode_cursor, PostView},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    shared::{self, Hot},
    state::AppState,
    subtitles,
};

const PAGE: i64 = 18;
const MAX_CAPTION: usize = 2200;
const MAX_CAROUSEL: usize = 10;
const MAX_REEL_MS: i32 = 180_000;
/// Long-form videos: up to an hour and 1 GB.
const MAX_VIDEO_MS: i32 = 3_600_000;
const MAX_TITLE: usize = 100;

/// The `type` filter the app sends: all, videos, shorts, photos or words.
fn kind_filter(t: Option<&str>) -> AppResult<&'static str> {
    Ok(match t.unwrap_or("all") {
        "all" | "" => "TRUE",
        "videos" => "p.kind = 'video'",
        "shorts" => "p.kind = 'reel'",
        "photos" => "p.kind IN ('photo', 'carousel')",
        "words" => "p.kind = 'text'",
        _ => return Err(AppError::BadRequest("Unknown type".into())),
    })
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/search/posts", get(search_posts))
        .route("/capture/ticket", post(capture_ticket))
        .route("/posts", post(create_post))
        .route(
            "/posts/{id}",
            get(get_post).patch(edit_post).delete(delete_post),
        )
        .route("/posts/{id}/like", post(like).delete(unlike))
        .route("/posts/{id}/save", post(save).delete(unsave))
        .route("/posts/{id}/repost", post(repost).delete(unrepost))
        .route("/posts/{id}/likes", get(likers))
        .route("/posts/{id}/writing", get(writing_log))
        .route("/posts/{id}/subtitles", get(get_subtitles))
        .route("/posts/{id}/quotes", get(quotes))
        .route("/feed", get(home_feed))
        .route("/feed/new", get(feed_new))
        .route("/posts/{id}/publish", post(publish_draft))
        .route("/posts/{id}/schedule", post(schedule).delete(unschedule))
        .route("/posts/{id}/restore", post(undo_delete))
        .route("/posts/{id}/pin", post(pin).delete(unpin))
        .route(
            "/posts/{id}/home",
            post(show_on_home).delete(hide_from_home),
        )
        .route("/me/drafts", get(drafts))
        .route("/users/{username}/pinned", get(pinned_posts))
        .route("/reels", get(reels))
        .route("/explore", get(explore))
        .route("/users/{username}/posts", get(user_posts))
        .route("/me/saved", get(saved_posts))
        .route("/tags/{tag}/posts", get(tag_posts))
        .route("/search/tags", get(search_tags))
        .route("/tags/trending", get(trending_tags))
}

pub use crate::routes::media::owned_media;

// ---------- create, read, edit, delete ----------

#[derive(Deserialize)]
struct CreatePost {
    kind: String,
    #[serde(default)]
    caption: String,
    /// Long videos have a title, like on YouTube.
    #[serde(default)]
    title: String,
    #[serde(default)]
    media_ids: Vec<Uuid>,
    #[serde(default)]
    tagged: Vec<String>,
    #[serde(default)]
    comments_disabled: bool,
    /// Save without publishing.
    #[serde(default)]
    draft: bool,
    /// Save it now and publish it by itself at this time.
    #[serde(default)]
    publish_at: Option<DateTime<Utc>>,
    /// Long videos: the series to add it to, as its newest part.
    #[serde(default)]
    series_id: Option<Uuid>,
    /// The steps behind the work, oldest first.
    #[serde(default)]
    process: Vec<ProcessInput>,
    /// The people who made it with you. Each one is asked to accept.
    #[serde(default)]
    credits: Vec<credits::CreditInput>,
    /// Slow comments: seconds each person waits between comments.
    #[serde(default)]
    comment_cooldown: i32,
    /// Words posts: the keystroke log from the composer (see `writing.rs`).
    #[serde(default)]
    writing: Option<Value>,
    /// Words posts: a poll.
    #[serde(default)]
    poll: Option<polls::PollInput>,
    /// A description of each photo or video, in the same order as `media_ids`.
    #[serde(default)]
    alt: Vec<String>,
    /// Subtitles of each video, in the same order as `media_ids`. Empty for none.
    #[serde(default)]
    subtitles: Vec<Vec<subtitles::Line>>,
    /// This post answers today's prompt (made live: camera photos or typed by hand).
    #[serde(default)]
    answer_prompt: bool,
    /// Quote another post: yours comments on it, and it shows inside yours.
    #[serde(default)]
    quote_of: Option<Uuid>,
}

const MAX_ALT: usize = 500;

fn check_alt(alt: &[String], media: usize) -> AppResult<()> {
    if alt.len() > media {
        return Err(AppError::BadRequest(
            "There are more descriptions than photos".into(),
        ));
    }
    if alt.iter().any(|a| a.trim().chars().count() > MAX_ALT) {
        return Err(AppError::BadRequest(format!(
            "Keep each description under {MAX_ALT} characters"
        )));
    }
    Ok(())
}

const COOLDOWNS: [i32; 5] = [0, 60, 300, 1800, 3600];

#[derive(Deserialize)]
struct ProcessInput {
    media_id: Uuid,
    #[serde(default)]
    note: String,
}

const MAX_PROCESS: usize = 8;

const MAX_DRAFTS: i64 = 50;
const MAX_DAYS_AHEAD: i64 = 365;

fn check_publish_at(at: DateTime<Utc>) -> AppResult<()> {
    let now = Utc::now();
    if at <= now {
        return Err(AppError::BadRequest(
            "Pick a time that's still to come".into(),
        ));
    }
    if at > now + chrono::Duration::days(MAX_DAYS_AHEAD) {
        return Err(AppError::BadRequest(
            "Posts can be scheduled up to a year ahead".into(),
        ));
    }
    Ok(())
}
const MAX_PINNED: i64 = 3;

async fn create_post(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<CreatePost>,
) -> AppResult<Json<PostView>> {
    if let Some(at) = b.publish_at {
        check_publish_at(at)?;
    }
    let draft = b.draft || b.publish_at.is_some();
    ratelimit::check(&s, &format!("post:{}", user.id), 60, 3600).await?;
    let caption = b.caption.trim().to_string();
    if caption.chars().count() > MAX_CAPTION {
        return Err(AppError::BadRequest(format!(
            "Captions can be at most {MAX_CAPTION} characters"
        )));
    }
    let mut seen = std::collections::HashSet::new();
    let ids: Vec<Uuid> = b
        .media_ids
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    let media = owned_media(&s, user.id, &ids).await?;
    media::refuse_generated(&media)?;
    let images = media.iter().filter(|m| m.media_type == "image").count();
    let videos = media.iter().filter(|m| m.media_type == "video").count();
    let audio = media.iter().any(|m| m.media_type == "audio");
    match b.kind.as_str() {
        "text" if media.is_empty() && !caption.is_empty() => {}
        "text" => {
            return Err(AppError::BadRequest(
                "Text posts need words and no photos".into(),
            ))
        }
        "photo" if images == 1 && media.len() == 1 => {}
        "photo" => {
            return Err(AppError::BadRequest(
                "A photo post has exactly one photo".into(),
            ))
        }
        "carousel" if (2..=MAX_CAROUSEL).contains(&media.len()) && !audio => {
            if media
                .iter()
                .any(|m| m.duration_ms.unwrap_or(0) > MAX_REEL_MS)
            {
                return Err(AppError::BadRequest(
                    "Videos in a carousel can be at most 3 minutes. Post longer ones as a video"
                        .into(),
                ));
            }
        }
        "carousel" => {
            return Err(AppError::BadRequest(format!(
                "A carousel has 2 to {MAX_CAROUSEL} photos or videos"
            )))
        }
        "reel" if videos == 1 && media.len() == 1 => {
            if media[0].duration_ms.unwrap_or(0) > MAX_REEL_MS {
                return Err(AppError::BadRequest(
                    "Reels can be at most 3 minutes long".into(),
                ));
            }
        }
        "reel" => return Err(AppError::BadRequest("A reel has exactly one video".into())),
        "video" if videos == 1 && media.len() == 1 => {
            if media[0].duration_ms.unwrap_or(0) > MAX_VIDEO_MS {
                return Err(AppError::BadRequest(
                    "Videos can be at most 1 hour long".into(),
                ));
            }
            let t = b.title.trim().chars().count();
            if t == 0 || t > MAX_TITLE {
                return Err(AppError::BadRequest(format!(
                    "Give your video a title of up to {MAX_TITLE} characters"
                )));
            }
        }
        "video" => {
            return Err(AppError::BadRequest(
                "A video post has exactly one video".into(),
            ))
        }
        _ => return Err(AppError::BadRequest("Unknown post type".into())),
    }

    if b.process.len() > MAX_PROCESS {
        return Err(AppError::BadRequest(format!(
            "Show up to {MAX_PROCESS} process steps"
        )));
    }
    if b.process
        .iter()
        .any(|p| p.note.trim().chars().count() > 120)
    {
        return Err(AppError::BadRequest(
            "Keep each step's note under 120 characters".into(),
        ));
    }
    if !COOLDOWNS.contains(&b.comment_cooldown) {
        return Err(AppError::BadRequest(
            "Slow comments can be off, 1, 5, 30 or 60 minutes".into(),
        ));
    }
    check_alt(&b.alt, media.len())?;
    let subs = subtitles::check(b.subtitles, &media)?;
    let writing = match (&b.writing, b.kind.as_str()) {
        (Some(log), "text") if log.to_string().len() <= 400_000 => {
            match crate::writing::verify(log, &caption) {
                Ok(summary) => Some((summary, log)),
                Err(e) => {
                    tracing::info!(error = %e, "writing record rejected");
                    None
                }
            }
        }
        _ => None,
    };
    let typed_live = writing.as_ref().is_some_and(|(w, _)| w.typed_live);
    let poll = match (&b.poll, b.kind.as_str()) {
        (None, _) => None,
        (Some(p), "text") => Some(polls::validate(p)?),
        (Some(_), _) => return Err(AppError::BadRequest("Polls go on words posts".into())),
    };
    let prompt_day = if b.answer_prompt {
        if draft {
            return Err(AppError::BadRequest(
                "Answers to the daily prompt are posted right away, not saved as drafts".into(),
            ));
        }
        let live = if b.kind == "text" {
            typed_live
        } else {
            !media.is_empty() && media.iter().all(|m| m.captured_live)
        };
        if !live {
            return Err(AppError::BadRequest(if b.kind == "text" {
                "Answers to the daily prompt are typed here by hand, not pasted".into()
            } else {
                "Answers to the daily prompt are shot live with the in-app camera".into()
            }));
        }
        let day = prompts::today();
        let done: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM posts WHERE author_id = $1 AND prompt_day = $2)",
        )
        .bind(user.id)
        .bind(day)
        .fetch_one(&s.db)
        .await?;
        if done {
            return Err(AppError::BadRequest(
                "You've already answered today's prompt. Come back tomorrow".into(),
            ));
        }
        Some(day)
    } else {
        None
    };
    let quoted = match b.quote_of {
        None => None,
        Some(q) => {
            let qp = content::one(&s, Some(user.id), q).await?;
            if qp.author.is_private && qp.author.id != user.id {
                return Err(AppError::BadRequest(
                    "Posts from private accounts can't be quoted".into(),
                ));
            }
            let blocked: bool = sqlx::query_scalar("SELECT is_blocked($1, $2)")
                .bind(qp.author.id)
                .bind(user.id)
                .fetch_one(&s.db)
                .await?;
            if blocked {
                return Err(AppError::NotFound("That post isn't available".into()));
            }
            Some(qp.author.id)
        }
    };
    let credited = credits::resolve(&s, user.id, &b.credits).await?;
    let step_ids: Vec<Uuid> = b.process.iter().map(|p| p.media_id).collect();
    let steps = owned_media(&s, user.id, &step_ids).await?;
    media::refuse_generated(&steps)?;
    if steps.iter().any(|m| m.media_type == "audio") {
        return Err(AppError::BadRequest(
            "Process steps are photos or videos".into(),
        ));
    }
    if draft {
        let drafts: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM posts WHERE author_id = $1 AND status = 'draft'",
        )
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
        if drafts >= MAX_DRAFTS {
            return Err(AppError::BadRequest(format!(
                "You can keep up to {MAX_DRAFTS} drafts. Publish or delete one first."
            )));
        }
    }
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    sqlx::query("INSERT INTO posts (id, author_id, kind, caption, comments_disabled, status, title, publish_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(id)
        .bind(user.id)
        .bind(&b.kind)
        .bind(&caption)
        .bind(b.comments_disabled)
        .bind(if draft { "draft" } else { "active" })
        .bind(if b.kind == "video" { b.title.trim() } else { "" })
        .bind(b.publish_at)
        .execute(&mut *tx)
        .await?;
    for (i, m) in media.iter().enumerate() {
        sqlx::query(
            "INSERT INTO post_media (post_id, media_id, position, alt, subtitles) VALUES ($1,$2,$3,$4,$5)",
        )
        .bind(id)
        .bind(m.id)
        .bind(i as i16)
        .bind(b.alt.get(i).map(|a| a.trim()).unwrap_or(""))
        .bind(subs.get(i))
        .execute(&mut *tx)
        .await?;
    }
    if let Some((summary, log)) = &writing {
        sqlx::query("UPDATE posts SET typed_live = $2, writing = $3 WHERE id = $1")
            .bind(id)
            .bind(summary.typed_live)
            .bind(json!({ "summary": summary, "events": log }))
            .execute(&mut *tx)
            .await?;
    }
    if let Some((options, closes_at)) = &poll {
        sqlx::query("INSERT INTO polls (post_id, options, closes_at) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(options)
            .bind(closes_at)
            .execute(&mut *tx)
            .await?;
    }
    if b.quote_of.is_some() {
        sqlx::query("UPDATE posts SET quote_of = $2 WHERE id = $1")
            .bind(id)
            .bind(b.quote_of)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(day) = prompt_day {
        sqlx::query("UPDATE posts SET prompt_day = $2 WHERE id = $1")
            .bind(id)
            .bind(day)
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
    for (i, step) in b.process.iter().enumerate() {
        sqlx::query(
            "INSERT INTO post_process (post_id, position, media_id, note) VALUES ($1,$2,$3,$4)",
        )
        .bind(id)
        .bind(i as i16)
        .bind(step.media_id)
        .bind(step.note.trim())
        .execute(&mut *tx)
        .await?;
    }
    for (i, (uid, role)) in credited.iter().enumerate() {
        sqlx::query(
            "INSERT INTO post_credits (post_id, user_id, role, position) VALUES ($1,$2,$3,$4)",
        )
        .bind(id)
        .bind(uid)
        .bind(role)
        .bind(i as i16)
        .execute(&mut *tx)
        .await?;
    }
    if b.comment_cooldown > 0 {
        sqlx::query("UPDATE posts SET comment_cooldown = $2 WHERE id = $1")
            .bind(id)
            .bind(b.comment_cooldown)
            .execute(&mut *tx)
            .await?;
    }
    let tagged: Vec<String> = b
        .tagged
        .iter()
        .map(|t| t.trim().trim_start_matches('@').to_lowercase())
        .take(20)
        .collect();
    sqlx::query(
        "INSERT INTO post_tags (post_id, user_id) SELECT $1, id FROM users WHERE username = ANY($2::citext[]) AND status = 'active' AND id <> $3 \
           AND NOT is_blocked(id, $3) AND (tag_policy = 'everyone' OR (tag_policy = 'following' AND EXISTS ( \
             SELECT 1 FROM follows f WHERE f.follower_id = users.id AND f.followee_id = $3 AND f.status = 'accepted'))) \
         ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(&tagged)
    .bind(user.id)
    .execute(&mut *tx)
    .await?;
    if let Some(series) = b.series_id {
        series::add(&mut tx, user.id, series, id).await?;
    }
    tx.commit().await?;
    if !draft {
        announce(&s, user.id, id, &caption).await?;
        tell_quoted(&s, quoted, user.id, id).await;
        notify_followers(&s, user.id, id);
    }
    Ok(Json(content::one_or_draft(&s, Some(user.id), id).await?))
}

async fn tell_quoted(s: &AppState, quoted: Option<Uuid>, author: Uuid, post: Uuid) {
    if let Some(q) = quoted {
        let t = Target {
            post: Some(post),
            comment: None,
        };
        notify(s, q, author, "quote", t).await;
    }
}

/// Tells tagged and mentioned people about a newly published post.
async fn announce(s: &AppState, author: Uuid, id: Uuid, caption: &str) -> AppResult<()> {
    let target = Target {
        post: Some(id),
        comment: None,
    };
    let tagged_ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM post_tags WHERE post_id = $1")
            .bind(id)
            .fetch_all(&s.db)
            .await?;
    for t in &tagged_ids {
        notify(s, *t, author, "tag", target).await;
    }
    notify_mentions(s, author, caption, target, &tagged_ids).await;
    credits::request(s, author, id).await
}

/// Publishes a draft as a new post, dated now. `if_due`: only when its time has come. Answers false
/// when there's nothing to publish (any more), so two servers can't publish it twice.
async fn publish(s: &AppState, author: Uuid, id: Uuid, if_due: bool) -> AppResult<bool> {
    let mut tx = s.db.begin().await?;
    // A poll in a draft runs for as long as was picked, counted from now.
    sqlx::query(
        "UPDATE polls SET closes_at = now() + (polls.closes_at - p.created_at) FROM posts p \
         WHERE polls.post_id = $1 AND p.id = $1 AND p.author_id = $2 AND p.status = 'draft'",
    )
    .bind(id)
    .bind(author)
    .execute(&mut *tx)
    .await?;
    let published: Option<(String, Option<Uuid>)> = sqlx::query_as(
        "UPDATE posts SET status = 'active', publish_at = NULL, created_at = now(), updated_at = now() \
         WHERE id = $1 AND author_id = $2 AND status = 'draft' AND (NOT $3 OR publish_at <= now()) \
         RETURNING caption, (SELECT q.author_id FROM posts q WHERE q.id = posts.quote_of AND q.status = 'active')",
    )
    .bind(id)
    .bind(author)
    .bind(if_due)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((caption, quoted)) = published else {
        return Ok(false);
    };
    tx.commit().await?;
    announce(s, author, id, &caption).await?;
    tell_quoted(s, quoted, author, id).await;
    notify_followers(s, author, id);
    Ok(true)
}

async fn publish_draft(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<PostView>> {
    ratelimit::check(&s, &format!("post:{}", user.id), 60, 3600).await?;
    if !publish(&s, user.id, id, false).await? {
        return Err(AppError::NotFound("That draft is gone".into()));
    }
    Ok(Json(content::one(&s, Some(user.id), id).await?))
}

/// Publishes the scheduled posts whose time has come. Runs every few seconds.
pub async fn publish_due(s: &AppState) -> AppResult<()> {
    // Someone who can't post right now doesn't get to by having planned it: it stays a draft.
    sqlx::query(
        "UPDATE posts p SET publish_at = NULL FROM users u \
         WHERE p.status = 'draft' AND p.publish_at <= now() AND u.id = p.author_id \
           AND (u.status <> 'active' OR u.suspended_until > now() OR u.too_young_at IS NOT NULL)",
    )
    .execute(&s.db)
    .await?;
    let due: Vec<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, author_id FROM posts WHERE status = 'draft' AND publish_at <= now() \
         ORDER BY publish_at LIMIT 200",
    )
    .fetch_all(&s.db)
    .await?;
    for (id, author) in due {
        // One that fails doesn't hold up the rest.
        if let Err(e) = publish(s, author, id, true).await {
            tracing::warn!("a scheduled post had trouble going out: {e}");
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct Schedule {
    publish_at: DateTime<Utc>,
}

async fn set_publish_at(
    s: &AppState,
    user: &AuthUser,
    id: Uuid,
    at: Option<DateTime<Utc>>,
) -> AppResult<Json<PostView>> {
    let n = sqlx::query(
        "UPDATE posts SET publish_at = $3, updated_at = now() WHERE id = $1 AND author_id = $2 AND status = 'draft'",
    )
    .bind(id)
    .bind(user.id)
    .bind(at)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound("That draft is gone".into()));
    }
    Ok(Json(content::one_or_draft(s, Some(user.id), id).await?))
}

/// Picks (or changes) when a draft goes out by itself.
async fn schedule(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Schedule>,
) -> AppResult<Json<PostView>> {
    check_publish_at(b.publish_at)?;
    set_publish_at(&s, &user, id, Some(b.publish_at)).await
}

/// Keeps a scheduled post as a plain draft.
async fn unschedule(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<PostView>> {
    set_publish_at(&s, &user, id, None).await
}

/// Your drafts: scheduled ones first, the next to go out on top, then the last edited.
async fn drafts(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Vec<PostView>>> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM posts WHERE author_id = $1 AND status = 'draft' ORDER BY publish_at NULLS LAST, updated_at DESC LIMIT 50",
    )
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(content::hydrate(&s, Some(user.id), &ids).await?))
}

/// Which pin group a post belongs to: reels are pinned on the Reels tab, everything
/// else on the Posts tab, and each group has its own limit.
fn pin_group(kind: &str) -> &'static str {
    if kind == "reel" {
        "kind = 'reel'"
    } else {
        "kind <> 'reel'"
    }
}

async fn set_pin(s: &AppState, user: &AuthUser, id: Uuid, on: bool) -> AppResult<Json<Value>> {
    let kind: Option<String> = sqlx::query_scalar(
        "SELECT kind FROM posts WHERE id = $1 AND author_id = $2 AND status = 'active'",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    let kind = kind.ok_or_else(|| AppError::NotFound("That post isn't yours or is gone".into()))?;
    if on {
        let group = pin_group(&kind);
        let pinned: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM posts WHERE author_id = $1 AND status = 'active' AND pinned_at IS NOT NULL AND id <> $2 AND {group}"
        )))
        .bind(user.id)
        .bind(id)
        .fetch_one(&s.db)
        .await?;
        if pinned >= MAX_PINNED {
            return Err(AppError::BadRequest(if kind == "reel" {
                format!("You can pin up to {MAX_PINNED} reels. Unpin one first.")
            } else {
                format!("You can pin up to {MAX_PINNED} posts. Unpin one first.")
            }));
        }
    }
    sqlx::query(
        "UPDATE posts SET pinned_at = CASE WHEN $3 THEN COALESCE(pinned_at, now()) END \
         WHERE id = $1 AND author_id = $2 AND status = 'active'",
    )
    .bind(id)
    .bind(user.id)
    .bind(on)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "pinned": on })))
}

async fn pin(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    set_pin(&s, &user, id, true).await
}

async fn unpin(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    set_pin(&s, &user, id, false).await
}

/// Keeps one of your reels off the home feed (or puts it back). The reel stays on your
/// Reels tab and in Reels either way.
async fn set_home(s: &AppState, user: &AuthUser, id: Uuid, hidden: bool) -> AppResult<Json<Value>> {
    let kind: Option<String> = sqlx::query_scalar(
        "SELECT kind FROM posts WHERE id = $1 AND author_id = $2 AND status IN ('active', 'draft')",
    )
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?;
    match kind.as_deref() {
        None => {
            return Err(AppError::NotFound(
                "That post isn't yours or is gone".into(),
            ))
        }
        Some("reel") => {}
        Some(_) => {
            return Err(AppError::BadRequest(
                "Only reels can be kept off the home feed".into(),
            ))
        }
    }
    sqlx::query("UPDATE posts SET hidden_from_home = $3 WHERE id = $1 AND author_id = $2")
        .bind(id)
        .bind(user.id)
        .bind(hidden)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "hidden_from_home": hidden })))
}

async fn hide_from_home(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    set_home(&s, &user, id, true).await
}

async fn show_on_home(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    set_home(&s, &user, id, false).await
}

#[derive(Deserialize)]
struct PinnedQuery {
    tab: Option<String>,
}

/// Pinned posts for the top of a profile tab, newest pin first: `?tab=posts` (the
/// default) or `?tab=reels`.
async fn pinned_posts(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(username): Path<String>,
    Query(q): Query<PinnedQuery>,
) -> AppResult<Json<Vec<PostView>>> {
    let group = match q.tab.as_deref().unwrap_or("posts") {
        "posts" => pin_group("post"),
        "reels" => pin_group("reel"),
        _ => return Err(AppError::BadRequest("Unknown tab".into())),
    };
    let viewer = v.map(|v| v.id);
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, can_see($2, id) FROM users WHERE username = $1 AND status = 'active'",
    )
    .bind(username.trim())
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    let (uid, visible) =
        row.ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))?;
    if !visible {
        return Err(AppError::Forbidden("This account is private".into()));
    }
    let ids: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT id FROM posts WHERE author_id = $1 AND status = 'active' AND pinned_at IS NOT NULL AND {group} \
         ORDER BY pinned_at DESC LIMIT $2"
    )))
    .bind(uid)
    .bind(MAX_PINNED)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(content::hydrate(&s, viewer, &ids).await?))
}

async fn get_post(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<PostView>> {
    Ok(Json(content::one_or_draft(&s, v.map(|v| v.id), id).await?))
}

#[derive(Deserialize)]
struct EditPost {
    caption: Option<String>,
    title: Option<String>,
    comments_disabled: Option<bool>,
    comment_cooldown: Option<i32>,
    /// New descriptions for the photos and videos, in order.
    alt: Option<Vec<String>>,
    /// New subtitles for the videos, in order. Empty takes them away.
    subtitles: Option<Vec<Vec<subtitles::Line>>>,
}

async fn edit_post(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<EditPost>,
) -> AppResult<Json<PostView>> {
    let caption = b.caption.map(|c| c.trim().to_string());
    if caption
        .as_ref()
        .is_some_and(|c| c.chars().count() > MAX_CAPTION)
    {
        return Err(AppError::BadRequest(format!(
            "Captions can be at most {MAX_CAPTION} characters"
        )));
    }
    let title = b.title.map(|t| t.trim().to_string());
    if title
        .as_ref()
        .is_some_and(|t| t.is_empty() || t.chars().count() > MAX_TITLE)
    {
        return Err(AppError::BadRequest(format!(
            "Titles are 1 to {MAX_TITLE} characters"
        )));
    }
    if b.comment_cooldown.is_some_and(|c| !COOLDOWNS.contains(&c)) {
        return Err(AppError::BadRequest(
            "Slow comments can be off, 1, 5, 30 or 60 minutes".into(),
        ));
    }
    let mut tx = s.db.begin().await?;
    // A moderator checked the old words, not these: the post can be flagged again, and starts over.
    sqlx::query(
        "UPDATE ai_flags f SET counted = false FROM posts p WHERE p.id = $1 AND f.post_id = p.id AND p.author_id = $2 \
           AND p.kind = 'text' AND p.ai_status = 'cleared' AND $3 <> p.caption",
    )
    .bind(id)
    .bind(user.id)
    .bind(&caption)
    .execute(&mut *tx)
    .await?;
    let n = sqlx::query(
        "UPDATE posts SET \
           ai_status = CASE WHEN $3 IS NOT NULL AND $3 <> caption AND kind = 'text' AND ai_status = 'cleared' THEN 'none' ELSE ai_status END, \
           typed_live = CASE WHEN $3 IS NOT NULL AND $3 <> caption THEN false ELSE typed_live END, \
           writing = CASE WHEN $3 IS NOT NULL AND $3 <> caption THEN NULL ELSE writing END, \
           caption = COALESCE($3, caption), comments_disabled = COALESCE($4, comments_disabled), \
           comment_cooldown = COALESCE($5, comment_cooldown), \
           title = CASE WHEN kind = 'video' THEN COALESCE($6, title) ELSE title END, updated_at = now() \
         WHERE id = $1 AND author_id = $2 AND status IN ('active', 'draft')",
    )
    .bind(id)
    .bind(user.id)
    .bind(&caption)
    .bind(b.comments_disabled)
    .bind(b.comment_cooldown)
    .bind(&title)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound(
            "That post isn't yours or is gone".into(),
        ));
    }
    if let Some(c) = &caption {
        sqlx::query("DELETE FROM post_hashtags WHERE post_id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        for tag in content::hashtags(c) {
            sqlx::query(
                "INSERT INTO post_hashtags (post_id, tag) VALUES ($1,$2) ON CONFLICT DO NOTHING",
            )
            .bind(id)
            .bind(tag)
            .execute(&mut *tx)
            .await?;
        }
    }
    if let Some(alt) = &b.alt {
        if alt.len() > 10 || alt.iter().any(|a| a.trim().chars().count() > MAX_ALT) {
            return Err(AppError::BadRequest(format!(
                "Keep each description under {MAX_ALT} characters"
            )));
        }
        for (i, a) in alt.iter().enumerate() {
            sqlx::query("UPDATE post_media SET alt = $3 WHERE post_id = $1 AND position = $2")
                .bind(id)
                .bind(i as i16)
                .bind(a.trim())
                .execute(&mut *tx)
                .await?;
        }
    }
    if let Some(lines) = b.subtitles {
        let media: Vec<content::MediaView> = sqlx::query_as(
            "SELECT m.id, m.media_type, m.url, m.thumb_url, m.width, m.height, m.duration_ms \
             FROM post_media pm JOIN media m ON m.id = pm.media_id WHERE pm.post_id = $1 ORDER BY pm.position",
        )
        .bind(id)
        .fetch_all(&mut *tx)
        .await?;
        for (i, subs) in subtitles::check(lines, &media)?.into_iter().enumerate() {
            sqlx::query(
                "UPDATE post_media SET subtitles = $3 WHERE post_id = $1 AND position = $2",
            )
            .bind(id)
            .bind(i as i16)
            .bind(subs)
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(Json(content::one_or_draft(&s, Some(user.id), id).await?))
}

/// The subtitles of each photo or video in a post, in order: a list of lines, empty for none.
async fn get_subtitles(
    State(s): State<AppState>,
    MaybeUser(viewer): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Vec<Value>>> {
    // Whoever can't see the post can't read its subtitles either.
    content::one_or_draft(&s, viewer.map(|u| u.id), id).await?;
    let lines: Vec<Value> = sqlx::query_scalar(
        "SELECT COALESCE(subtitles, '[]') FROM post_media WHERE post_id = $1 ORDER BY position",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(lines))
}

/// The full keystroke log behind a words post, for the "watch it being written" replay.
async fn writing_log(
    State(s): State<AppState>,
    MaybeUser(viewer): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let viewer = viewer.map(|u| u.id);
    content::one_or_draft(&s, viewer, id).await?;
    let log: Option<Value> = sqlx::query_scalar("SELECT writing FROM posts WHERE id = $1")
        .bind(id)
        .fetch_one(&s.db)
        .await?;
    log.map(Json)
        .ok_or_else(|| AppError::NotFound("This post has no writing record".into()))
}

async fn delete_post(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let author: Uuid = sqlx::query_scalar("UPDATE posts SET removed_from = status, status = 'removed', removed_by = $2, removed_at = now(), updated_at = now() WHERE id = $1 AND (author_id = $2 OR ($3 AND status = 'active')) AND status IN ('active', 'draft') RETURNING author_id")
        .bind(id)
        .bind(user.id)
        .bind(user.is_team())
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That post isn't yours or is gone".into()))?;
    if author != user.id {
        decisions::record(&s, decisions::removal(author, "post", id, user.id)).await?;
    }
    Ok(Json(json!({ "deleted": true })))
}

/// How long the Undo button works. The app shows it for a few seconds; the rest covers slow
/// connections.
pub const UNDO_SECONDS: i32 = 120;

/// Puts back a post you just deleted, as it was (live or a draft).
async fn undo_delete(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<PostView>> {
    let n = sqlx::query(
        // A scheduled post whose time passed meanwhile comes back as a plain draft.
        "UPDATE posts SET status = removed_from, publish_at = CASE WHEN publish_at > now() THEN publish_at END, removed_from = NULL, removed_by = NULL, removed_at = NULL, updated_at = now() \
         WHERE id = $1 AND status = 'removed' AND removed_by = $2 AND removed_from IS NOT NULL \
           AND removed_at > now() - make_interval(secs => $3)",
    )
    .bind(id)
    .bind(user.id)
    .bind(UNDO_SECONDS as f64)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound("It's too late to undo that".into()));
    }
    decisions::put_back(&s, "post", id).await?;
    Ok(Json(content::one_or_draft(&s, Some(user.id), id).await?))
}

// ---------- likes, saves, reposts ----------

/// Adds or removes a row in likes/saves/reposts and keeps the post's counter in step.
async fn toggle(
    s: &AppState,
    user: &AuthUser,
    post_id: Uuid,
    table: &str,
    counter: Option<&str>,
    on: bool,
) -> AppResult<Json<Value>> {
    let author: Uuid = sqlx::query_scalar(
        "SELECT author_id FROM posts WHERE id = $1 AND status = 'active' AND can_see($2, author_id)",
    )
    .bind(post_id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That post isn't available".into()))?;
    let mut tx = s.db.begin().await?;
    let sql = if on {
        format!("INSERT INTO {table} (user_id, post_id) VALUES ($1,$2) ON CONFLICT DO NOTHING")
    } else {
        format!("DELETE FROM {table} WHERE user_id = $1 AND post_id = $2")
    };
    let changed = sqlx::query(sqlx::AssertSqlSafe(sql))
        .bind(user.id)
        .bind(post_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if let (Some(col), 1) = (counter, changed) {
        let delta = if on { 1 } else { -1 };
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE posts SET {col} = GREATEST({col} + $2, 0) WHERE id = $1"
        )))
        .bind(post_id)
        .bind(delta)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    let kind = match table {
        "likes" => Some("like"),
        "reposts" => Some("repost"),
        _ => None,
    };
    if let (Some(kind), 1) = (kind, changed) {
        let t = Target {
            post: Some(post_id),
            comment: None,
        };
        if on {
            notify(s, author, user.id, kind, t).await;
        } else {
            retract(s, author, user.id, kind, t).await;
        }
    }
    let (liked, saved, reposted, like_count, repost_count): (bool, bool, bool, i32, i32) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM likes WHERE user_id = $2 AND post_id = p.id), \
                EXISTS (SELECT 1 FROM saves WHERE user_id = $2 AND post_id = p.id), \
                EXISTS (SELECT 1 FROM reposts WHERE user_id = $2 AND post_id = p.id), \
                CASE WHEN u.hide_like_counts AND u.id <> $2 THEN 0 ELSE p.like_count END, p.repost_count \
         FROM posts p JOIN users u ON u.id = p.author_id WHERE p.id = $1",
    )
    .bind(post_id)
    .bind(user.id)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({
        "liked": liked, "saved": saved, "reposted": reposted,
        "like_count": like_count, "repost_count": repost_count,
    })))
}

async fn like(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("like:{}", u.id), 600, 3600).await?;
    toggle(&s, &u, id, "likes", Some("like_count"), true).await
}
async fn unlike(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    toggle(&s, &u, id, "likes", Some("like_count"), false).await
}
async fn save(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("save:{}", u.id), 600, 3600).await?;
    toggle(&s, &u, id, "saves", None, true).await
}
async fn unsave(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    toggle(&s, &u, id, "saves", None, false).await
}
async fn repost(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("repost:{}", u.id), 200, 3600).await?;
    let p = content::one(&s, Some(u.id), id).await?;
    if p.author.id == u.id {
        return Err(AppError::BadRequest(
            "You can't repost your own post".into(),
        ));
    }
    if p.author.is_private {
        return Err(AppError::BadRequest(
            "Posts from private accounts can't be reposted".into(),
        ));
    }
    toggle(&s, &u, id, "reposts", Some("repost_count"), true).await
}
async fn unrepost(
    State(s): State<AppState>,
    u: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    toggle(&s, &u, id, "reposts", Some("repost_count"), false).await
}

async fn likers(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Vec<UserSummary>>> {
    let viewer = v.map(|v| v.id);
    content::one(&s, viewer, id).await?;
    let list = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM likes l JOIN users u ON u.id = l.user_id WHERE l.post_id = $1 AND u.status = 'active' \
           AND ($2::uuid IS NULL OR NOT is_blocked($2, u.id)) \
         ORDER BY l.created_at DESC LIMIT 100"
    )))
    .bind(id)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

// ---------- feeds ----------

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum FeedItem {
    Post { post: Box<PostView> },
    Ad { ad: ads::AdView },
}

#[derive(Serialize)]
pub struct FeedPage {
    pub items: Vec<FeedItem>,
    pub next_cursor: Option<String>,
    /// The server's time when this was read. `/feed/new?since=` counts what came after it.
    pub as_of: DateTime<Utc>,
}

#[derive(Deserialize)]
pub struct CursorQuery {
    cursor: Option<String>,
    tab: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

#[derive(sqlx::FromRow)]
struct FeedRow {
    post_id: Uuid,
    at: DateTime<Utc>,
    reposter: Option<Uuid>,
}

/// Posts and reposts from people you follow, plus your own, newest first. Takes the newest page
/// from each person and merges those, so it doesn't matter how many posts there are in all.
/// Logged-out visitors get the public feed instead.
async fn home_feed(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<CursorQuery>,
) -> AppResult<Json<FeedPage>> {
    let Some(user) = user else {
        return public_feed(&s, &q).await;
    };
    let as_of = Utc::now();
    let (at, after_id) = decode_cursor(q.cursor.as_deref())?;
    let kf = kind_filter(q.kind.as_deref())?;
    let rows = sqlx::query_as::<_, FeedRow>(sqlx::AssertSqlSafe(format!(
        "WITH followed AS MATERIALIZED (SELECT followee_id AS id FROM follows WHERE follower_id = $1 AND status = 'accepted' \
           AND followee_id NOT IN (SELECT muted_id FROM mutes WHERE muter_id = $1)), \
         items AS ( \
           SELECT x.id AS post_id, x.created_at AS at, NULL::uuid AS reposter \
           FROM (SELECT id FROM followed UNION SELECT $1) f CROSS JOIN LATERAL ( \
             SELECT p.id, p.created_at FROM posts p \
             WHERE p.author_id = f.id AND p.status = 'active' AND {kf} AND NOT p.hidden_from_home AND (p.created_at, p.id) < ($2, $3) \
             ORDER BY p.created_at DESC, p.id DESC LIMIT $4) x \
           UNION ALL \
           SELECT x.post_id, x.created_at, f.id FROM followed f CROSS JOIN LATERAL ( \
             SELECT r.post_id, r.created_at FROM reposts r JOIN posts p ON p.id = r.post_id \
             WHERE r.user_id = f.id AND (r.created_at, r.post_id) < ($2, $3) \
               AND p.status = 'active' AND {kf} AND NOT p.hidden_from_home AND p.author_id <> $1 \
               AND p.author_id NOT IN (SELECT muted_id FROM mutes WHERE muter_id = $1) \
             ORDER BY r.created_at DESC, r.post_id DESC LIMIT $4) x \
         ) \
         SELECT post_id, at, reposter FROM items ORDER BY at DESC, post_id DESC LIMIT $4"
    )))
    .bind(user.id)
    .bind(at)
    .bind(after_id)
    .bind(PAGE)
    .fetch_all(&s.db)
    .await?;
    let next_cursor = (rows.len() as i64 == PAGE)
        .then(|| rows.last().map(|r| encode_cursor(r.at, r.post_id)))
        .flatten();

    let mut seen = std::collections::HashSet::new();
    let rows: Vec<FeedRow> = rows
        .into_iter()
        .filter(|r| seen.insert(r.post_id))
        .collect();
    let ids: Vec<Uuid> = rows.iter().map(|r| r.post_id).collect();
    let mut posts = content::hydrate(&s, Some(user.id), &ids).await?;
    let reposter_ids: Vec<Uuid> = rows.iter().filter_map(|r| r.reposter).collect();
    if !reposter_ids.is_empty() {
        let reposters = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
            "SELECT {SUMMARY_COLUMNS} FROM users u WHERE u.id = ANY($1)"
        )))
        .bind(&reposter_ids)
        .fetch_all(&s.db)
        .await?;
        for p in posts.iter_mut() {
            if let Some(rid) = rows
                .iter()
                .find(|r| r.post_id == p.id)
                .and_then(|r| r.reposter)
            {
                p.reposted_by = reposters.iter().find(|u| u.id == rid).cloned();
            }
        }
    }
    let items = ads::mix(&s, &user, "feed", posts).await;
    Ok(Json(FeedPage {
        items,
        next_cursor,
        as_of,
    }))
}

#[derive(Deserialize)]
struct NewQuery {
    since: DateTime<Utc>,
    #[serde(rename = "type")]
    kind: Option<String>,
}

/// How many posts and reposts by other people joined your home feed after `since`, counted up
/// to 50. Lets the app offer them when you come back to it, without loading the feed again.
async fn feed_new(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<NewQuery>,
) -> AppResult<Json<Value>> {
    let kf = kind_filter(q.kind.as_deref())?;
    let n: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "WITH followed AS (SELECT followee_id FROM follows WHERE follower_id = $1 AND status = 'accepted' \
           AND followee_id NOT IN (SELECT muted_id FROM mutes WHERE muter_id = $1)) \
         SELECT count(*) FROM ( \
           SELECT p.id FROM posts p \
             WHERE p.status = 'active' AND {kf} AND NOT p.hidden_from_home AND p.created_at > $2 \
               AND p.author_id <> $1 AND p.author_id IN (SELECT followee_id FROM followed) \
           UNION \
           SELECT r.post_id FROM reposts r JOIN posts p ON p.id = r.post_id \
             WHERE p.status = 'active' AND {kf} AND NOT p.hidden_from_home AND r.created_at > $2 \
               AND r.user_id IN (SELECT followee_id FROM followed) AND p.author_id <> $1 \
               AND p.author_id NOT IN (SELECT muted_id FROM mutes WHERE muter_id = $1) \
           LIMIT 50) fresh"
    )))
    .bind(user.id)
    .bind(q.since)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({ "count": n })))
}

/// What logged-out visitors see on Home: the newest posts from public accounts.
/// No reposts, no ads, and nothing from private accounts.
async fn public_feed(s: &AppState, q: &CursorQuery) -> AppResult<Json<FeedPage>> {
    let kf = kind_filter(q.kind.as_deref())?;
    let sql = format!(
        "SELECT p.id, p.created_at FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE p.status = 'active' AND u.status = 'active' AND NOT u.is_private AND {kf} \
           AND (p.created_at, p.id) < ($2, $3) \
         ORDER BY 2 DESC, 1 DESC LIMIT $4"
    );
    page_of(s, None, &sql, None, q.cursor.as_deref()).await
}

#[derive(Deserialize)]
pub struct OffsetQuery {
    #[serde(default)]
    offset: i64,
    #[serde(rename = "type")]
    kind: Option<String>,
}

/// Popular posts of one kind that the viewer may see and hasn't muted, best first. `new_people`
/// leaves out their own posts and people they follow. The order is the same for everyone and kept
/// for a moment (see shared.rs); who may see what is checked here for each viewer.
struct Popular {
    hot: std::sync::Arc<std::collections::HashMap<&'static str, Vec<Hot>>>,
    viewer: Option<Uuid>,
    follows: std::collections::HashSet<Uuid>,
    /// Muted, or blocked either way.
    hidden: std::collections::HashSet<Uuid>,
}

impl Popular {
    async fn load(s: &AppState, viewer: Option<Uuid>) -> AppResult<Self> {
        let mut p = Popular {
            hot: shared::hot(s).await?,
            viewer,
            follows: Default::default(),
            hidden: Default::default(),
        };
        if viewer.is_some() {
            let rows: Vec<(Uuid, bool)> = sqlx::query_as(
                "SELECT followee_id, true FROM follows WHERE follower_id = $1 AND status = 'accepted' \
                 UNION ALL SELECT muted_id, false FROM mutes WHERE muter_id = $1 \
                 UNION ALL SELECT blocked_id, false FROM blocks WHERE blocker_id = $1 \
                 UNION ALL SELECT blocker_id, false FROM blocks WHERE blocked_id = $1",
            )
            .bind(viewer)
            .fetch_all(&s.db)
            .await?;
            for (id, follows) in rows {
                if follows {
                    p.follows.insert(id);
                } else {
                    p.hidden.insert(id);
                }
            }
        }
        Ok(p)
    }

    /// One page, and whether there may be more after it.
    fn page(&self, kind: &str, new_people: bool, offset: i64, limit: usize) -> (Vec<Uuid>, bool) {
        let ids: Vec<Uuid> = self
            .hot
            .get(kind)
            .into_iter()
            .flatten()
            .filter(|h| {
                let mine = Some(h.author_id) == self.viewer;
                let follows = self.follows.contains(&h.author_id);
                (!h.is_private || mine || follows)
                    && !self.hidden.contains(&h.author_id)
                    && !(new_people && (mine || follows))
            })
            .skip(usize::try_from(offset).unwrap_or(0))
            .take(limit)
            .map(|h| h.id)
            .collect();
        let more = ids.len() == limit;
        (ids, more)
    }

    /// The first page falls back to people you follow: a brand-new network has little to explore.
    fn explore(&self, kind: &str, offset: i64, limit: usize) -> (Vec<Uuid>, bool) {
        let found = self.page(kind, true, offset, limit);
        if !found.0.is_empty() || offset > 0 {
            return found;
        }
        let own = |h: &&Hot| Some(h.author_id) == self.viewer;
        let mine: std::collections::HashSet<Uuid> = self
            .hot
            .get(kind)
            .into_iter()
            .flatten()
            .filter(own)
            .map(|h| h.id)
            .collect();
        let (mut ids, _) = self.page(kind, false, 0, limit + mine.len());
        ids.retain(|id| !mine.contains(id));
        ids.truncate(limit);
        let more = ids.len() == limit;
        (ids, more)
    }
}

/// The reels tab: reels from everyone you can see, ranked.
async fn reels(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<OffsetQuery>,
) -> AppResult<Json<Value>> {
    let viewer = user.as_ref().map(|u| u.id);
    let offset = q.offset.max(0);
    let (ids, more) = Popular::load(&s, viewer)
        .await?
        .page("shorts", false, offset, 10);
    let posts = content::hydrate(&s, viewer, &ids).await?;
    // Ads are paced per login session, so logged-out visitors see none.
    let items = match &user {
        Some(user) => ads::mix(&s, user, "reels", posts).await,
        None => posts
            .into_iter()
            .map(|post| FeedItem::Post {
                post: Box::new(post),
            })
            .collect(),
    };
    Ok(Json(
        json!({ "items": items, "next_offset": more.then_some(offset + 10) }),
    ))
}

/// The explore grid: popular photos, carousels and reels from accounts you don't follow yet.
async fn explore(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<OffsetQuery>,
) -> AppResult<Json<Value>> {
    let viewer = user.map(|u| u.id);
    kind_filter(q.kind.as_deref())?; // refuses unknown kinds
    let popular = Popular::load(&s, viewer).await?;
    let offset = q.offset.max(0);
    let (ids, next) = match q.kind.as_deref() {
        None | Some("" | "all") => balanced(&popular, offset),
        Some(kind) => {
            let (ids, more) = popular.explore(kind, offset, 24);
            (ids, more.then_some(offset + 24))
        }
    };
    let posts = content::hydrate(&s, viewer, &ids).await?;
    Ok(Json(json!({ "items": posts, "next_offset": next })))
}

/// "All" on Explore: an even share of long videos, shorts, photos and words,
/// interleaved, so no one kind takes over the page.
fn balanced(popular: &Popular, offset: i64) -> (Vec<Uuid>, Option<i64>) {
    const EACH: usize = 6;
    const WHOLE: i64 = EACH as i64 * 4;
    let lanes: Vec<(Vec<Uuid>, bool)> = ["videos", "shorts", "photos", "words"]
        .iter()
        .map(|k| popular.explore(k, offset / WHOLE * EACH as i64, EACH))
        .collect();
    let ids = (0..EACH)
        .flat_map(|i| lanes.iter().filter_map(move |(ids, _)| ids.get(i).copied()))
        .collect();
    let more = lanes.iter().any(|(_, more)| *more);
    (ids, more.then_some(offset + WHOLE))
}

async fn page_of(
    s: &AppState,
    viewer: Option<Uuid>,
    sql: &str,
    bind_id: Option<Uuid>,
    cursor: Option<&str>,
) -> AppResult<Json<FeedPage>> {
    let as_of = Utc::now();
    let (at, after) = decode_cursor(cursor)?;
    let rows: Vec<(Uuid, DateTime<Utc>)> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(bind_id)
        .bind(at)
        .bind(after)
        .bind(PAGE)
        .fetch_all(&s.db)
        .await?;
    let next_cursor: Option<String> = (rows.len() as i64 == PAGE)
        .then(|| rows.last().map(|r| encode_cursor(r.1, r.0)))
        .flatten();
    let ids: Vec<Uuid> = rows.iter().map(|r| r.0).collect();
    let posts = content::hydrate(s, viewer, &ids).await?;
    Ok(Json(FeedPage {
        items: posts
            .into_iter()
            .map(|post| FeedItem::Post {
                post: Box::new(post),
            })
            .collect(),
        next_cursor,
        as_of,
    }))
}

/// Profile tabs: posts, reels, reposts, tagged, commented.
async fn user_posts(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(username): Path<String>,
    Query(q): Query<CursorQuery>,
) -> AppResult<Json<FeedPage>> {
    let viewer = v.map(|v| v.id);
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, can_see($2, id) FROM users WHERE username = $1 AND status = 'active'",
    )
    .bind(username.trim())
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    let (uid, visible) =
        row.ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))?;
    if !visible {
        return Err(AppError::Forbidden("This account is private".into()));
    }
    let tail = "ORDER BY 2 DESC, 1 DESC LIMIT $4";
    let sql = match q.tab.as_deref().unwrap_or("posts") {
        "posts" => format!("SELECT id, created_at FROM posts WHERE author_id = $1 AND status = 'active' AND kind <> 'reel' AND pinned_at IS NULL AND (created_at, id) < ($2, $3) {tail}"),
        "reels" => format!("SELECT id, created_at FROM posts WHERE author_id = $1 AND status = 'active' AND kind = 'reel' AND pinned_at IS NULL AND (created_at, id) < ($2, $3) {tail}"),
        "reposts" => format!("SELECT post_id, created_at FROM reposts WHERE user_id = $1 AND (created_at, post_id) < ($2, $3) {tail}"),
        "tagged" => format!(
            "SELECT p.id, p.created_at FROM post_tags t JOIN posts p ON p.id = t.post_id WHERE t.user_id = $1 AND p.status = 'active' AND (p.created_at, p.id) < ($2, $3) {tail}"
        ),
        "credited" => format!(
            "SELECT p.id, p.created_at FROM post_credits c JOIN posts p ON p.id = c.post_id \
             WHERE c.user_id = $1 AND c.accepted_at IS NOT NULL AND p.status = 'active' AND (p.created_at, p.id) < ($2, $3) {tail}"
        ),
        "commented" => format!(
            "SELECT post_id, at FROM (SELECT post_id, max(created_at) AS at FROM comments WHERE author_id = $1 AND status = 'active' GROUP BY post_id) c \
             WHERE (at, post_id) < ($2, $3) {tail}"
        ),
        _ => return Err(AppError::BadRequest("Unknown tab".into())),
    };
    page_of(&s, viewer, &sql, Some(uid), q.cursor.as_deref()).await
}

async fn saved_posts(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<CursorQuery>,
) -> AppResult<Json<FeedPage>> {
    page_of(
        &s,
        Some(user.id),
        "SELECT post_id, created_at FROM saves WHERE user_id = $1 AND (created_at, post_id) < ($2, $3) ORDER BY 2 DESC, 1 DESC LIMIT $4",
        Some(user.id),
        q.cursor.as_deref(),
    )
    .await
}

async fn tag_posts(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(tag): Path<String>,
    Query(q): Query<CursorQuery>,
) -> AppResult<Json<Value>> {
    let tag = tag.trim().trim_start_matches('#').to_lowercase();
    let viewer = v.map(|v| v.id);
    let (at, after) = decode_cursor(q.cursor.as_deref())?;
    let rows: Vec<(Uuid, DateTime<Utc>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT p.id, p.created_at FROM post_hashtags h JOIN posts p ON p.id = h.post_id JOIN users u ON u.id = p.author_id \
         WHERE h.tag = $1 AND p.status = 'active' AND {} AND (p.created_at, p.id) < ($2, $3) \
         ORDER BY 2 DESC, 1 DESC LIMIT $4",
        content::visible_author("$5")
    )))
    .bind(&tag)
    .bind(at)
    .bind(after)
    .bind(PAGE)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    // Counting a big tag's posts takes longer than finding the newest ones, so that number is
    // the shared one, without what only this viewer can or can't see.
    let shared = shared::tags(&s).await?.count(&tag);
    let count: i64 = if shared >= 1000 {
        shared
    } else {
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT count(*) FROM post_hashtags h JOIN posts p ON p.id = h.post_id JOIN users u ON u.id = p.author_id \
         WHERE h.tag = $1 AND p.status = 'active' AND {}",
        content::visible_author("$2")
    )))
    .bind(&tag)
    .bind(viewer)
    .fetch_one(&s.db)
    .await?
    };
    let next_cursor: Option<String> = (rows.len() as i64 == PAGE)
        .then(|| rows.last().map(|r| encode_cursor(r.1, r.0)))
        .flatten();
    let ids: Vec<Uuid> = rows.iter().map(|r| r.0).collect();
    let posts = content::hydrate(&s, viewer, &ids).await?;
    Ok(Json(
        json!({ "tag": tag, "post_count": count, "items": posts, "next_cursor": next_cursor }),
    ))
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
}

/// Tags used most in the last week by public accounts.
async fn trending_tags(State(s): State<AppState>) -> AppResult<Json<Value>> {
    let tags = shared::tags(&s).await?;
    Ok(Json(tag_list(
        tags.trending.iter().map(|(t, n)| (t.as_str(), *n)),
    )))
}

fn tag_list<'a>(tags: impl Iterator<Item = (&'a str, i64)>) -> Value {
    tags.map(|(tag, n)| json!({ "tag": tag, "post_count": n }))
        .collect()
}

async fn search_tags(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    let term = q.q.trim().trim_start_matches('#').to_lowercase();
    if term.is_empty() {
        return Ok(Json(json!([])));
    }
    let tags = shared::tags(&s).await?;
    let mut found = tags.starting_with(&term, 20);
    // The shared counts leave out private accounts, so people with one get their own tags added.
    let own: Vec<(String, i64)> = sqlx::query_as(
        "SELECT lower(h.tag::text), count(*) FROM posts p JOIN users u ON u.id = p.author_id \
         JOIN post_hashtags h ON h.post_id = p.id \
         WHERE p.author_id = $1 AND u.is_private AND p.status = 'active' AND starts_with(lower(h.tag::text), $2) \
         GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 20",
    )
    .bind(user.map(|u| u.id))
    .bind(&term)
    .fetch_all(&s.db)
    .await?;
    for (tag, n) in &own {
        match found.iter_mut().find(|(t, _)| t == tag) {
            Some(both) => both.1 += n,
            None => found.push((tag, *n)),
        }
    }
    found.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    found.truncate(20);
    Ok(Json(tag_list(found.into_iter())))
}

/// A one-time ticket the in-app camera asks for right before it takes a photo.
/// An upload that carries it within 90 seconds is marked "Shot on Human".
async fn capture_ticket(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("capture:{}", user.id), 120, 3600).await?;
    let ticket = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let mut r = s.redis.clone();
    let _: () =
        redis::AsyncCommands::set_ex(&mut r, format!("capture:{ticket}"), user.id.to_string(), 90)
            .await?;
    Ok(Json(json!({ "ticket": ticket, "expires_in": 90 })))
}

#[derive(Deserialize)]
struct PostSearch {
    #[serde(default)]
    q: String,
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    offset: i64,
}

/// How many of the newest matches a search ranks.
const SEARCH_DEPTH: i64 = 400;

/// Searches titles and captions, best matches first, filtered by type.
async fn search_posts(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<PostSearch>,
) -> AppResult<Json<Value>> {
    let viewer = user.map(|u| u.id);
    let term = q.q.trim();
    if term.is_empty() {
        return Ok(Json(json!({ "items": [], "next_offset": null })));
    }
    let kf = kind_filter(q.kind.as_deref())?;
    let like = |words: &str| {
        format!(
            "%{}%",
            words
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        )
    };
    let words: Vec<String> = term.split_whitespace().map(like).collect();
    let visible = content::visible_author("$1");
    // The index of letters needs three in a row. Shorter ones ("ai", or two Chinese characters)
    // are looked for in the newest posts only, instead of reading every post there is.
    // So are separate words in a language that writes them together: the index of words can't tell
    // where those begin.
    let apart = term.contains(char::is_whitespace) && term.chars().any(content::no_spaces);
    let from = if apart || term.chars().count() < 3 {
        "(SELECT * FROM posts WHERE status = 'active' ORDER BY created_at DESC, id DESC LIMIT 20000)"
    } else {
        "posts"
    };
    // One plain word is found by its letters. More words may also stand apart, in any order.
    let matches = if apart {
        "NOT EXISTS (SELECT 1 FROM unnest($5::text[]) w WHERE NOT (p.title ILIKE w OR p.caption ILIKE w))"
    } else if term.chars().all(char::is_alphanumeric) {
        "(p.title ILIKE $3 OR p.caption ILIKE $3)"
    } else {
        "(to_tsvector('simple', p.title || ' ' || p.caption) @@ plainto_tsquery('simple', $2) \
          OR p.title ILIKE $3 OR p.caption ILIKE $3)"
    };
    // Ranks the newest matches: a common word is in more posts than anyone looks through.
    let ids: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT x.id FROM (SELECT p.id, p.title, p.caption, p.like_count, p.created_at, p.author_id FROM {from} p \
           WHERE p.status = 'active' AND {kf} AND {matches} AND $5::text[] IS NOT NULL \
           ORDER BY p.created_at DESC, p.id DESC LIMIT {SEARCH_DEPTH}) x \
         JOIN users u ON u.id = x.author_id WHERE {visible} \
         ORDER BY ts_rank(to_tsvector('simple', x.title || ' ' || x.caption), plainto_tsquery('simple', $2)) DESC, \
           x.like_count DESC, x.created_at DESC \
         LIMIT 24 OFFSET $4"
    )))
    // Planned for these very words: the best way to find a rare word is the worst for a common one.
    .persistent(false)
    .bind(viewer)
    .bind(term)
    .bind(like(term))
    .bind(q.offset.max(0))
    .bind(words)
    .fetch_all(&s.db)
    .await?;
    let n = ids.len() as i64;
    let posts = content::hydrate(&s, viewer, &ids).await?;
    Ok(Json(
        json!({ "items": posts, "next_offset": if n == 24 { Some(q.offset + n) } else { None::<i64> } }),
    ))
}

/// Posts that quote this one, newest first.
async fn quotes(
    State(s): State<AppState>,
    MaybeUser(viewer): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Vec<PostView>>> {
    let viewer = viewer.map(|u| u.id);
    content::one(&s, viewer, id).await?;
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT p.id FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE p.quote_of = $1 AND p.status = 'active' AND u.status = 'active' \
           AND ($2::uuid IS NULL OR NOT is_blocked(p.author_id, $2)) \
         ORDER BY p.created_at DESC LIMIT 50",
    )
    .bind(id)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(content::hydrate(&s, viewer, &ids).await?))
}

#[cfg(test)]
mod tests {
    use super::pin_group;

    #[test]
    fn reels_and_posts_are_pinned_separately() {
        assert_eq!(pin_group("reel"), "kind = 'reel'");
        for kind in ["photo", "carousel", "video", "text"] {
            assert_eq!(pin_group(kind), "kind <> 'reel'");
        }
    }
}
