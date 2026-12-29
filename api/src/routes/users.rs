use axum::{
    extract::{DefaultBodyLimit, Multipart, Path, Query, State},
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::routes::notifications::{notify, retract, Target as Notice};
use crate::{
    auth::{suspended, AuthUser, MaybeUser},
    content,
    error::{AppError, AppResult},
    lang,
    models::{Me, Profile, UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::{auth::load_me, birthday, calls, comments},
    state::AppState,
    validate, words,
    worker::{self, Picture},
};

const PAGE: i64 = 30;
/// Whether the viewer (a bind such as `$3`, NULL for visitors) and `u` blocked each other. Read
/// once per query, instead of the `is_blocked` function once per person.
pub fn not_blocked(viewer: &str) -> String {
    format!(
        "u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = {viewer} \
                      UNION ALL SELECT blocker_id FROM blocks WHERE blocked_id = {viewer})"
    )
}
const MAX_AVATAR_BYTES: usize = 8 * 1024 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/me", get(me).patch(update_me))
        .route(
            "/me/avatar",
            post(upload_avatar)
                .delete(remove_avatar)
                .layer(DefaultBodyLimit::max(MAX_AVATAR_BYTES + 64 * 1024)),
        )
        .route("/me/follow-requests", get(follow_requests))
        .route(
            "/me/follow-requests/{username}/accept",
            post(accept_request),
        )
        .route(
            "/me/follow-requests/{username}/decline",
            post(decline_request),
        )
        .route("/users/{username}", get(profile))
        .route("/users/{username}/followers", get(followers))
        .route("/users/{username}/following", get(following))
        .route("/users/{username}/follow", post(follow).delete(unfollow))
        .route(
            "/users/{username}/post-alerts",
            post(post_alerts_on).delete(post_alerts_off),
        )
        .route("/users/{username}/follower", delete(remove_follower))
        .route("/me/suggestions", get(suggestions))
        .route("/users/{username}/block", post(block).delete(unblock))
        .route("/users/{username}/mute", post(mute).delete(unmute))
        .route("/me/blocked", get(blocked_list))
        .route("/me/muted", get(muted_list))
}

async fn me(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Me>> {
    Ok(Json(load_me(&s, user.id).await?))
}

#[derive(Deserialize)]
struct UpdateMe {
    username: Option<String>,
    display_name: Option<String>,
    bio: Option<String>,
    is_private: Option<bool>,
    website: Option<String>,
    pronouns: Option<String>,
    dm_policy: Option<String>,
    comment_policy: Option<String>,
    hidden_words: Option<Vec<String>>,
    tag_policy: Option<String>,
    hide_like_counts: Option<bool>,
    notify_off: Option<Vec<String>>,
    notify_push_off: Option<Vec<String>>,
    notify_email_off: Option<Vec<String>>,
    email_digest: Option<String>,
    /// Minutes to pause notifications for; 0 resumes them.
    pause_minutes: Option<i64>,
    /// "everyone" or "following": whose activity pops up on a device.
    notify_from: Option<String>,
    quiet_hours: Option<QuietHours>,
    mention_policy: Option<String>,
    call_policy: Option<String>,
    show_in_suggestions: Option<bool>,
    gender: Option<String>,
    /// "" goes by the device.
    language: Option<String>,
    device_language: Option<String>,
}

/// When nothing pops up, every day. `on: false` turns it off.
#[derive(Deserialize)]
struct QuietHours {
    on: bool,
    /// Minutes since midnight.
    #[serde(default)]
    from: i16,
    #[serde(default)]
    to: i16,
    /// Whose clock, such as "Asia/Kuala_Lumpur".
    #[serde(default)]
    zone: String,
}

async fn check_quiet_hours(s: &AppState, q: &QuietHours) -> AppResult<()> {
    if !q.on {
        return Ok(());
    }
    let day = 0..24 * 60;
    if !day.contains(&q.from) || !day.contains(&q.to) || q.from == q.to {
        return Err(AppError::BadRequest(
            "Quiet hours need a different start and end".into(),
        ));
    }
    let known: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1)")
            .bind(&q.zone)
            .fetch_one(&s.db)
            .await?;
    if !known {
        return Err(AppError::BadRequest(
            "We don't know your device's time zone".into(),
        ));
    }
    Ok(())
}

const MAX_HIDDEN_WORDS: usize = 200;
const MAX_HIDDEN_WORD: usize = 50;

/// Hidden words as they're compared: lower case, single spaces, each once.
fn hidden_words(list: &[String]) -> AppResult<Vec<String>> {
    let mut out: Vec<String> = vec![];
    for w in list {
        let w = w
            .to_lowercase()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if w.chars().count() > MAX_HIDDEN_WORD {
            return Err(AppError::BadRequest(format!(
                "Hidden words can be at most {MAX_HIDDEN_WORD} characters each"
            )));
        }
        if !w.is_empty() && !out.contains(&w) {
            out.push(w);
        }
    }
    if out.len() > MAX_HIDDEN_WORDS {
        return Err(AppError::BadRequest(format!(
            "You can hide up to {MAX_HIDDEN_WORDS} words"
        )));
    }
    Ok(out)
}

const NOTIFY_KINDS: &[&str] = &[
    "like",
    "comment",
    "reply",
    "comment_like",
    "follow",
    "follow_request",
    "follow_accept",
    "mention",
    "tag",
    "repost",
    "vouch",
    "credit",
    "credit_accept",
    "met",
    "quote",
    "post",
];

fn one_of(v: &Option<String>, allowed: &[&str], what: &str) -> AppResult<()> {
    match v {
        Some(x) if !allowed.contains(&x.as_str()) => {
            Err(AppError::BadRequest(format!("Unknown {what} setting")))
        }
        _ => Ok(()),
    }
}

async fn update_me(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<UpdateMe>,
) -> AppResult<Json<Me>> {
    // Settings stay open to people who are suspended; what others see of them doesn't.
    if let Some(until) = user.suspended_until {
        if b.username.is_some()
            || b.display_name.is_some()
            || b.bio.is_some()
            || b.website.is_some()
            || b.pronouns.is_some()
        {
            return Err(suspended(until));
        }
    }
    let username = b.username.as_deref().map(validate::username).transpose()?;
    let display_name = b
        .display_name
        .as_deref()
        .map(validate::display_name)
        .transpose()?;
    let bio = b.bio.as_deref().map(validate::bio).transpose()?;
    let website = b.website.as_deref().map(|w| w.trim().to_string());
    if let Some(w) = &website {
        if w.chars().count() > 100
            || (!w.is_empty() && (w.contains(char::is_whitespace) || !w.contains('.')))
        {
            return Err(AppError::BadRequest(
                "That doesn't look like a website address".into(),
            ));
        }
    }
    let pronouns = b.pronouns.as_deref().map(|p| p.trim().to_string());
    if pronouns.as_ref().is_some_and(|p| p.chars().count() > 30) {
        return Err(AppError::BadRequest(
            "Pronouns can be at most 30 characters".into(),
        ));
    }
    one_of(&b.dm_policy, &["everyone", "following", "none"], "messages")?;
    one_of(&b.comment_policy, &["everyone", "followers"], "comments")?;
    one_of(&b.tag_policy, &["everyone", "following", "none"], "tags")?;
    one_of(
        &b.gender,
        &["", "female", "male", "nonbinary", "other", "prefer_not"],
        "gender",
    )?;
    one_of(
        &b.mention_policy,
        &["everyone", "following", "none"],
        "mentions",
    )?;
    one_of(&b.call_policy, &["everyone", "following", "none"], "calls")?;
    if [&b.dm_policy, &b.call_policy]
        .into_iter()
        .any(|p| p.as_deref() == Some("everyone"))
        && birthday::under_18(&s, user.id).await?
    {
        return Err(AppError::Forbidden(
            "Until you're 18, only people you follow can start a chat with you or call you".into(),
        ));
    }
    one_of(
        &b.email_digest,
        &["off", "daily", "weekly"],
        "email summary",
    )?;
    one_of(&b.notify_from, &["everyone", "following"], "notification")?;
    if let Some(q) = &b.quiet_hours {
        check_quiet_hours(&s, q).await?;
    }
    one_of(&b.language, &[&[""], lang::CODES].concat(), "language")?;
    one_of(&b.device_language, lang::CODES, "language")?;
    for list in [&b.notify_off, &b.notify_push_off, &b.notify_email_off]
        .into_iter()
        .flatten()
    {
        if list.iter().any(|k| !NOTIFY_KINDS.contains(&k.as_str())) {
            return Err(AppError::BadRequest("Unknown notification type".into()));
        }
    }
    if b.pause_minutes
        .is_some_and(|m| !(0..=60 * 24 * 30).contains(&m))
    {
        return Err(AppError::BadRequest(
            "You can pause notifications for up to 30 days".into(),
        ));
    }

    let hidden = b.hidden_words.as_deref().map(hidden_words).transpose()?;
    let quiet = b.quiet_hours.as_ref().filter(|q| q.on);
    let mut tx = s.db.begin().await?;
    if b.is_private == Some(false) {
        lock_followers(&mut tx, user.id, "pg_advisory_xact_lock").await?;
    }
    sqlx::query(
        "UPDATE users SET username = COALESCE($2, username), display_name = COALESCE($3, display_name), \
         bio = COALESCE($4, bio), is_private = COALESCE($5, is_private), website = COALESCE($6, website), \
         pronouns = COALESCE($7, pronouns), dm_policy = COALESCE($8, dm_policy), comment_policy = COALESCE($9, comment_policy), \
         tag_policy = COALESCE($10, tag_policy), hide_like_counts = COALESCE($11, hide_like_counts), \
         notify_off = COALESCE($12, notify_off), gender = COALESCE($13, gender), \
         notify_push_off = COALESCE($14, notify_push_off), notify_email_off = COALESCE($15, notify_email_off), \
         email_digest = COALESCE($16, email_digest), mention_policy = COALESCE($17, mention_policy), \
         show_in_suggestions = COALESCE($18, show_in_suggestions), \
         language = COALESCE($20, language), device_language = COALESCE($21, device_language), \
         call_policy = COALESCE($22, call_policy), hidden_words = COALESCE($23, hidden_words), \
         notify_paused_until = CASE WHEN $19::bigint IS NULL THEN notify_paused_until \
                                    WHEN $19 = 0 THEN NULL ELSE now() + make_interval(mins => $19::int) END, \
         notify_from = COALESCE($24, notify_from), \
         quiet_from = CASE WHEN $25 THEN $26 ELSE quiet_from END, quiet_to = CASE WHEN $25 THEN $27 ELSE quiet_to END, \
         quiet_zone = CASE WHEN $25 THEN $28 ELSE quiet_zone END, \
         updated_at = now() WHERE id = $1",
    )
    .bind(user.id)
    .bind(username)
    .bind(display_name)
    .bind(bio)
    .bind(b.is_private)
    .bind(website)
    .bind(pronouns)
    .bind(&b.dm_policy)
    .bind(&b.comment_policy)
    .bind(&b.tag_policy)
    .bind(b.hide_like_counts)
    .bind(&b.notify_off)
    .bind(&b.gender)
    .bind(&b.notify_push_off)
    .bind(&b.notify_email_off)
    .bind(&b.email_digest)
    .bind(&b.mention_policy)
    .bind(b.show_in_suggestions)
    .bind(b.pause_minutes)
    .bind(&b.language)
    .bind(&b.device_language)
    .bind(&b.call_policy)
    .bind(&hidden)
    .bind(&b.notify_from)
    .bind(b.quiet_hours.is_some())
    .bind(quiet.map(|q| q.from))
    .bind(quiet.map(|q| q.to))
    .bind(quiet.map(|q| q.zone.as_str()))
    .execute(&mut *tx)
    .await?;
    // Going public accepts everyone who was waiting.
    let mut let_in: Vec<Uuid> = vec![];
    if b.is_private == Some(false) {
        let_in = sqlx::query_scalar(
            "UPDATE follows SET status = 'accepted' WHERE followee_id = $1 AND status = 'pending' \
             RETURNING follower_id",
        )
        .bind(user.id)
        .fetch_all(&mut *tx)
        .await?;
        // Their requests turn into news of a follower, as when you accept one, if you want that news.
        sqlx::query(
            "UPDATE notifications n SET kind = 'follow' WHERE user_id = $1 AND kind = 'follow_request' \
               AND actor_id = ANY($2) \
               AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = $1 AND 'follow' = ANY(u.notify_off)) \
               AND NOT EXISTS (SELECT 1 FROM notifications o \
                 WHERE o.user_id = $1 AND o.actor_id = n.actor_id AND o.kind = 'follow')",
        )
        .bind(user.id)
        .bind(&let_in)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM notifications WHERE user_id = $1 AND kind = 'follow_request'")
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    if !let_in.is_empty() {
        let s = s.clone();
        tokio::spawn(async move {
            for id in let_in {
                notify(&s, id, user.id, "follow_accept", Notice::default()).await;
            }
        });
    }
    Ok(Json(load_me(&s, user.id).await?))
}

async fn upload_avatar(
    State(s): State<AppState>,
    user: AuthUser,
    mut form: Multipart,
) -> AppResult<Json<Me>> {
    ratelimit::check(&s, &format!("avatar:{}", user.id), 30, 3600).await?;
    let mut file: Option<Picture> = None;
    while let Some(field) = form
        .next_field()
        .await
        .map_err(|e| AppError::BadRequest(e.to_string()))?
    {
        if field.name() == Some("file") {
            let name = field.file_name().unwrap_or("avatar").to_string();
            let mime = field
                .content_type()
                .unwrap_or("application/octet-stream")
                .to_string();
            let bytes = field
                .bytes()
                .await
                .map_err(|e| AppError::BadRequest(e.to_string()))?;
            if bytes.len() > MAX_AVATAR_BYTES {
                return Err(AppError::BadRequest("Photos can be at most 8 MB".into()));
            }
            file = Some(Picture { bytes, name, mime });
        }
    }
    let file = file.ok_or_else(|| AppError::BadRequest("Choose a photo to upload".into()))?;
    if !file.mime.starts_with("image/") {
        return Err(AppError::BadRequest(
            "Profile pictures must be images".into(),
        ));
    }

    // The Python media worker crops, resizes and stores the image.
    let made = worker::store_picture(&s, "avatar", file, "Could not process that photo").await?;
    sqlx::query("UPDATE users SET avatar_url = $2, updated_at = now() WHERE id = $1")
        .bind(user.id)
        .bind(made.url)
        .execute(&s.db)
        .await?;
    Ok(Json(load_me(&s, user.id).await?))
}

async fn remove_avatar(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Me>> {
    sqlx::query("UPDATE users SET avatar_url = NULL, updated_at = now() WHERE id = $1")
        .bind(user.id)
        .execute(&s.db)
        .await?;
    Ok(Json(load_me(&s, user.id).await?))
}

struct Target {
    id: Uuid,
    is_private: bool,
}

async fn find_user(s: &AppState, username: &str) -> AppResult<Target> {
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, is_private FROM users WHERE username = $1 AND status = 'active'",
    )
    .bind(username.trim())
    .fetch_optional(&s.db)
    .await?;
    row.map(|(id, is_private)| Target { id, is_private })
        .ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))
}

/// Like `find_user`, also for an account that has been banned since: what you did about someone
/// can still be undone.
async fn find_anyone(s: &AppState, username: &str) -> AppResult<Uuid> {
    sqlx::query_scalar("SELECT id FROM users WHERE username = $1")
        .bind(username.trim())
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(gone)
}

/// Following someone holds this shared, and going public holds it alone (`function` says which).
/// Otherwise a request made at that very moment comes too late to be let in, and is left waiting
/// for an answer that a public account never gives.
async fn lock_followers(
    tx: &mut sqlx::PgTransaction<'_>,
    followee: Uuid,
    function: &'static str,
) -> AppResult<()> {
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "SELECT {function}(hashtextextended('followers:' || $1::text, 0))"
    )))
    .bind(followee)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn follow_status(s: &AppState, follower: Uuid, followee: Uuid) -> AppResult<String> {
    let st: Option<String> = sqlx::query_scalar(
        "SELECT status FROM follows WHERE follower_id = $1 AND followee_id = $2",
    )
    .bind(follower)
    .bind(followee)
    .fetch_optional(&s.db)
    .await?;
    Ok(st.unwrap_or_else(|| "none".into()))
}

/// Whether `me` blocked `other`, and whether `other` blocked `me`.
async fn block_state(s: &AppState, me: Uuid, other: Uuid) -> AppResult<(bool, bool)> {
    let row: (bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2), \
                EXISTS (SELECT 1 FROM blocks WHERE blocker_id = $2 AND blocked_id = $1)",
    )
    .bind(me)
    .bind(other)
    .fetch_one(&s.db)
    .await?;
    Ok(row)
}

fn gone() -> AppError {
    AppError::NotFound("That account doesn't exist".into())
}

async fn can_view(s: &AppState, viewer: Option<Uuid>, target: &Target) -> AppResult<bool> {
    if let Some(v) = viewer {
        if v != target.id {
            match block_state(s, v, target.id).await? {
                (_, true) => return Err(gone()),
                (true, _) => return Ok(false),
                _ => {}
            }
        }
    }
    if !target.is_private || viewer == Some(target.id) {
        return Ok(true);
    }
    match viewer {
        Some(v) => Ok(follow_status(s, v, target.id).await? == "accepted"),
        None => Ok(false),
    }
}

async fn profile(
    State(s): State<AppState>,
    MaybeUser(viewer): MaybeUser,
    Path(username): Path<String>,
) -> AppResult<Json<Profile>> {
    #[derive(sqlx::FromRow)]
    struct Row {
        id: Uuid,
        username: String,
        display_name: String,
        bio: String,
        website: String,
        pronouns: String,
        avatar_url: Option<String>,
        is_private: bool,
        followers_count: i64,
        following_count: i64,
        posts_count: i64,
        vouched: bool,
        badges: Vec<String>,
        vouch_count: i64,
        met_count: i64,
    }
    let viewer_id = viewer.as_ref().map(|v| v.id);
    let row = sqlx::query_as::<_, Row>(sqlx::AssertSqlSafe(format!(
        "SELECT id, username::text AS username, display_name, bio, website, pronouns, avatar_url, is_private, \
           follower_count::bigint AS followers_count, \
           following_count::bigint AS following_count, \
           (SELECT count(*) FROM posts p WHERE p.author_id = users.id AND p.status = 'active' AND {}) AS posts_count, \
           (vouched_at IS NOT NULL) AS vouched, user_badges(users) AS badges, \
           (SELECT count(*) FROM vouches v JOIN users x ON x.id = v.voucher_id WHERE v.vouchee_id = users.id AND x.status = 'active') AS vouch_count, \
           (SELECT count(*) FROM meetings m WHERE m.user_a = users.id OR m.user_b = users.id) AS met_count \
         FROM users WHERE username = $1 AND status = 'active'",
        content::old_enough("$2")
    )))
    .bind(username.trim())
    .bind(viewer_id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))?;

    let is_me = viewer_id == Some(row.id);
    let (blocked, muted) = match viewer_id {
        Some(v) if !is_me => {
            let (i_blocked, they_blocked) = block_state(&s, v, row.id).await?;
            if they_blocked {
                // To someone you've blocked, your account looks like it doesn't exist.
                return Err(gone());
            }
            let muted: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM mutes WHERE muter_id = $1 AND muted_id = $2)",
            )
            .bind(v)
            .bind(row.id)
            .fetch_one(&s.db)
            .await?;
            (i_blocked, muted)
        }
        _ => (false, false),
    };
    let (status, follows_you) = match viewer_id {
        Some(v) if !is_me => (
            follow_status(&s, v, row.id).await?,
            follow_status(&s, row.id, v).await? == "accepted",
        ),
        _ => ("none".to_string(), false),
    };
    let notify_posts: bool = match viewer_id {
        Some(v) if status == "accepted" => sqlx::query_scalar(
            "SELECT notify_posts FROM follows WHERE follower_id = $1 AND followee_id = $2",
        )
        .bind(v)
        .bind(row.id)
        .fetch_optional(&s.db)
        .await?
        .unwrap_or(false),
        _ => false,
    };
    let can_view = !blocked && (is_me || !row.is_private || status == "accepted");
    let (vouched_by_me, can_vouch) = match viewer_id {
        Some(v) if !is_me => sqlx::query_as::<_, (bool, bool)>(
            "SELECT EXISTS (SELECT 1 FROM vouches WHERE voucher_id = $1 AND vouchee_id = $2), \
                    EXISTS (SELECT 1 FROM users WHERE id = $1 AND (vouched_at IS NOT NULL OR role = 'admin'))",
        )
        .bind(v)
        .bind(row.id)
        .fetch_one(&s.db)
        .await?,
        _ => (false, false),
    };
    let met_by_me: bool = match viewer_id {
        Some(v) if !is_me => sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM meetings WHERE user_a = LEAST($1::uuid, $2::uuid) AND user_b = GREATEST($1::uuid, $2::uuid))",
        )
        .bind(v)
        .bind(row.id)
        .fetch_one(&s.db)
        .await?,
        _ => false,
    };
    Ok(Json(Profile {
        met_count: row.met_count,
        met_by_me,
        id: row.id,
        username: row.username,
        display_name: row.display_name,
        bio: row.bio,
        website: row.website,
        pronouns: row.pronouns,
        avatar_url: row.avatar_url,
        is_private: row.is_private,
        followers_count: row.followers_count,
        following_count: row.following_count,
        posts_count: row.posts_count,
        follow_status: status,
        notify_posts,
        follows_you,
        is_me,
        can_view,
        blocked,
        muted,
        vouched: row.vouched,
        badges: row.badges,
        vouch_count: row.vouch_count,
        vouched_by_me,
        can_vouch,
    }))
}

#[derive(Deserialize)]
struct PageQuery {
    #[serde(default)]
    offset: i64,
    /// Only people with this in their name.
    #[serde(default)]
    q: String,
}

/// Someone in a list of followers, and how the viewer is connected to them.
#[derive(Serialize, sqlx::FromRow)]
struct Listed {
    #[sqlx(flatten)]
    #[serde(flatten)]
    user: UserSummary,
    follow_status: String,
    follows_you: bool,
}

async fn list_follows(
    s: &AppState,
    viewer: Option<Uuid>,
    username: &str,
    page: PageQuery,
    followers: bool,
) -> AppResult<Json<Vec<Listed>>> {
    let target = find_user(s, username).await?;
    if !can_view(s, viewer, &target).await? {
        return Err(AppError::Forbidden("This account is private".into()));
    }
    let (join_col, where_col) = if followers {
        ("follower_id", "followee_id")
    } else {
        ("followee_id", "follower_id")
    };
    let q: String = page
        .q
        .trim()
        .trim_start_matches('@')
        .chars()
        .take(50)
        .collect();
    let named = if q.is_empty() {
        "$5::text IS NOT NULL"
    } else {
        "(u.username::text ILIKE fold($5) OR fold(u.display_name) LIKE fold($5))"
    };
    let list = sqlx::query_as::<_, Listed>(sqlx::AssertSqlSafe(format!(
        // Looked up one at a time, like `each_author` in content.rs.
        "SELECT {SUMMARY_COLUMNS}, \
           COALESCE((SELECT m.status FROM follows m WHERE m.follower_id = $4 AND m.followee_id = u.id), 'none') AS follow_status, \
           EXISTS (SELECT 1 FROM follows m WHERE m.follower_id = u.id AND m.followee_id = $4 AND m.status = 'accepted') AS follows_you \
         FROM follows f CROSS JOIN LATERAL \
           (SELECT * FROM users u WHERE u.id = f.{join_col} AND u.status = 'active' AND {} AND {named} OFFSET 0) u \
         WHERE f.{where_col} = $1 AND f.status = 'accepted' \
         ORDER BY f.created_at DESC, u.id LIMIT $2 OFFSET $3",
        not_blocked("$4")
    )))
    .bind(target.id)
    .bind(PAGE)
    .bind(page.offset.max(0))
    .bind(viewer)
    .bind(words::contains(&q))
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

async fn followers(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(username): Path<String>,
    Query(q): Query<PageQuery>,
) -> AppResult<Json<Vec<Listed>>> {
    list_follows(&s, v.map(|v| v.id), &username, q, true).await
}

async fn following(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(username): Path<String>,
    Query(q): Query<PageQuery>,
) -> AppResult<Json<Vec<Listed>>> {
    list_follows(&s, v.map(|v| v.id), &username, q, false).await
}

async fn follow(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("follow:{}", user.id), 300, 3600).await?;
    let target = find_user(&s, &username).await?;
    if target.id == user.id {
        return Err(AppError::BadRequest("You can't follow yourself".into()));
    }
    match block_state(&s, user.id, target.id).await? {
        (_, true) => return Err(gone()),
        (true, _) => {
            return Err(AppError::BadRequest(
                "You've blocked this account. Unblock it first.".into(),
            ))
        }
        _ => {}
    }
    let mut tx = s.db.begin().await?;
    lock_followers(&mut tx, target.id, "pg_advisory_xact_lock_shared").await?;
    // Re-following keeps an existing accepted follow as it is.
    let saved: String = sqlx::query_scalar(
        "INSERT INTO follows (follower_id, followee_id, status) \
         SELECT $1, id, CASE WHEN is_private THEN 'pending' ELSE 'accepted' END FROM users WHERE id = $2 \
         ON CONFLICT (follower_id, followee_id) DO UPDATE SET status = follows.status RETURNING status",
    )
    .bind(user.id)
    .bind(target.id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    let kind = if saved == "pending" {
        "follow_request"
    } else {
        "follow"
    };
    notify(&s, target.id, user.id, kind, Notice::default()).await;
    Ok(Json(json!({ "follow_status": saved })))
}

/// Takes back what both were told about a follow that's over. Left behind, it would also keep them
/// from being told the next time.
async fn retract_follow(s: &AppState, follower: Uuid, followee: Uuid) {
    for kind in ["follow", "follow_request"] {
        retract(s, followee, follower, kind, Notice::default()).await;
    }
    retract(s, follower, followee, "follow_accept", Notice::default()).await;
}

async fn unfollow(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let target = find_user(&s, &username).await?;
    sqlx::query("DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2")
        .bind(user.id)
        .bind(target.id)
        .execute(&s.db)
        .await?;
    retract_follow(&s, user.id, target.id).await;
    Ok(Json(json!({ "follow_status": "none" })))
}

async fn post_alerts_on(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    set_post_alerts(&s, &user, &username, true).await
}

async fn post_alerts_off(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    set_post_alerts(&s, &user, &username, false).await
}

/// Whether to be told each time someone you follow posts. Unfollowing forgets the choice.
async fn set_post_alerts(
    s: &AppState,
    user: &AuthUser,
    username: &str,
    on: bool,
) -> AppResult<Json<Value>> {
    let target = find_user(s, username).await?;
    let saved = sqlx::query(
        "UPDATE follows SET notify_posts = $3 \
         WHERE follower_id = $1 AND followee_id = $2 AND status = 'accepted'",
    )
    .bind(user.id)
    .bind(target.id)
    .bind(on)
    .execute(&s.db)
    .await?
    .rows_affected();
    if on && saved == 0 {
        return Err(AppError::BadRequest(
            "Follow them first to hear about new posts".into(),
        ));
    }
    Ok(Json(json!({ "notify_posts": on })))
}

async fn remove_follower(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let target = find_user(&s, &username).await?;
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2")
        .bind(target.id)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    // Or they'd still find your close friends stories on your profile.
    sqlx::query("DELETE FROM close_friends WHERE owner_id = $2 AND friend_id = $1")
        .bind(target.id)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    retract_follow(&s, target.id, user.id).await;
    Ok(Json(json!({ "removed": true })))
}

async fn follow_requests(
    State(s): State<AppState>,
    user: AuthUser,
) -> AppResult<Json<Vec<UserSummary>>> {
    let list = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM follows f JOIN users u ON u.id = f.follower_id \
         WHERE f.followee_id = $1 AND f.status = 'pending' AND u.status = 'active' ORDER BY f.created_at DESC LIMIT 200"
    )))
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

async fn accept_request(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let requester = find_user(&s, &username).await?;
    let n = sqlx::query("UPDATE follows SET status = 'accepted' WHERE follower_id = $1 AND followee_id = $2 AND status = 'pending'")
        .bind(requester.id)
        .bind(user.id)
        .execute(&s.db)
        .await?
        .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound("That request is gone".into()));
    }
    retract(
        &s,
        user.id,
        requester.id,
        "follow_request",
        Notice::default(),
    )
    .await;
    notify(&s, user.id, requester.id, "follow", Notice::default()).await;
    notify(
        &s,
        requester.id,
        user.id,
        "follow_accept",
        Notice::default(),
    )
    .await;
    Ok(Json(json!({ "accepted": true })))
}

async fn decline_request(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let requester = find_user(&s, &username).await?;
    sqlx::query(
        "DELETE FROM follows WHERE follower_id = $1 AND followee_id = $2 AND status = 'pending'",
    )
    .bind(requester.id)
    .bind(user.id)
    .execute(&s.db)
    .await?;
    // Or the list goes on asking about it.
    retract(
        &s,
        user.id,
        requester.id,
        "follow_request",
        Notice::default(),
    )
    .await;
    Ok(Json(json!({ "declined": true })))
}

#[derive(Serialize, sqlx::FromRow)]
struct Suggestion {
    #[sqlx(flatten)]
    #[serde(flatten)]
    user: UserSummary,
    bio: String,
    followers_count: i64,
    /// How many people you follow also follow them.
    mutual_count: i64,
    /// One of those people, to show "Followed by ...".
    followed_by: Option<String>,
    /// How many of the asked-for tags they've posted with.
    tag_matches: i64,
}

#[derive(Deserialize)]
struct SuggestQuery {
    /// Tags you're interested in, separated by commas.
    tags: Option<String>,
}

const MAX_SUGGEST_TAGS: usize = 40;

/// People to follow: first those who post with the tags you asked for, then those followed by
/// people you follow (looking at the sixty you followed last), then popular public accounts. Someone nobody you know follows is only
/// suggested once they've posted something, so following them adds to your feed.
/// Logged-out visitors get the popular public accounts only.
async fn suggestions(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<SuggestQuery>,
) -> AppResult<Json<Vec<Suggestion>>> {
    let tags: Vec<String> = q
        .tags
        .unwrap_or_default()
        .split(',')
        .map(|t| t.trim().trim_start_matches('#').to_lowercase())
        .filter(|t| !t.is_empty())
        .take(MAX_SUGGEST_TAGS)
        .collect();
    let list = sqlx::query_as::<_, Suggestion>(sqlx::AssertSqlSafe(format!(
        "WITH mine AS (SELECT followee_id FROM follows WHERE follower_id = $1 AND status = 'accepted'), \
         lately AS (SELECT followee_id FROM follows WHERE follower_id = $1 AND status = 'accepted' ORDER BY created_at DESC LIMIT 60), \
         friends AS ( \
           SELECT f.followee_id AS id, count(*) AS mutual_count, (array_agg(f.follower_id))[1] AS friend \
           FROM lately CROSS JOIN LATERAL (SELECT follower_id, followee_id FROM follows \
             WHERE follower_id = lately.followee_id AND status = 'accepted' LIMIT 100) f \
           WHERE f.followee_id <> $1 AND f.followee_id NOT IN (SELECT followee_id FROM mine) \
           GROUP BY f.followee_id ORDER BY 2 DESC LIMIT 100), \
         topical AS ( \
           SELECT p.author_id AS id, count(DISTINCT h.tag) AS tag_matches \
           FROM (SELECT DISTINCT unnest($2::text[]) AS tag) w \
           CROSS JOIN LATERAL (SELECT tag, post_id FROM post_hashtags WHERE tag = w.tag ORDER BY post_id DESC LIMIT 300) h \
           JOIN posts p ON p.id = h.post_id AND p.status = 'active' AND {} \
           JOIN users u ON u.id = p.author_id AND u.status = 'active' AND NOT u.is_private \
           GROUP BY p.author_id \
           ORDER BY 2 DESC, max(p.created_at) DESC LIMIT 60), \
         popular AS ( \
           SELECT u.id FROM users u WHERE u.status = 'active' AND NOT u.is_private \
             AND EXISTS (SELECT 1 FROM posts p WHERE p.author_id = u.id AND p.status = 'active') \
           ORDER BY u.follower_count DESC, u.created_at DESC LIMIT 60), \
         pool AS (SELECT id FROM friends UNION SELECT id FROM topical UNION SELECT id FROM popular) \
         SELECT {SUMMARY_COLUMNS}, u.bio, u.follower_count::bigint AS followers_count, \
                coalesce(fr.mutual_count, 0) AS mutual_count, \
                (SELECT username::text FROM users WHERE id = fr.friend) AS followed_by, \
                coalesce(t.tag_matches, 0) AS tag_matches \
         FROM pool JOIN users u ON u.id = pool.id AND u.status = 'active' AND u.show_in_suggestions \
         LEFT JOIN friends fr ON fr.id = pool.id LEFT JOIN topical t ON t.id = pool.id \
         WHERE pool.id IS DISTINCT FROM $1 AND NOT EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.followee_id = pool.id) \
           AND {} \
         ORDER BY tag_matches DESC, mutual_count DESC, u.follower_count DESC, u.created_at DESC \
         LIMIT 12",
        content::old_enough("$1"),
        not_blocked("$1")
    )))
    .bind(user.map(|u| u.id))
    .bind(&tags)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

/// Blocking removes follows both ways and hides each of you from the other.
async fn block(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let target = find_user(&s, &username).await?;
    if target.id == user.id {
        return Err(AppError::BadRequest("You can't block yourself".into()));
    }
    if block_state(&s, user.id, target.id).await?.1 {
        return Err(gone());
    }
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    )
    .bind(user.id)
    .bind(target.id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM follows WHERE (follower_id = $1 AND followee_id = $2) OR (follower_id = $2 AND followee_id = $1)",
    )
    .bind(user.id)
    .bind(target.id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM close_friends WHERE (owner_id = $1 AND friend_id = $2) OR (owner_id = $2 AND friend_id = $1)",
    )
    .bind(user.id)
    .bind(target.id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "DELETE FROM notifications WHERE (user_id = $1 AND actor_id = $2) OR (user_id = $2 AND actor_id = $1)",
    )
    .bind(user.id)
    .bind(target.id)
    .execute(&mut *tx)
    .await?;
    comments::on_block(&mut tx, user.id, target.id).await?;
    tx.commit().await?;
    calls::end_all(&s, user.id, Some(target.id)).await?;
    Ok(Json(json!({ "blocked": true })))
}

async fn unblock(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let target = find_anyone(&s, &username).await?;
    let mut tx = s.db.begin().await?;
    sqlx::query("DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2")
        .bind(user.id)
        .bind(target)
        .execute(&mut *tx)
        .await?;
    comments::on_unblock(&mut tx, user.id, target).await?;
    tx.commit().await?;
    Ok(Json(json!({ "blocked": false })))
}

/// Muting hides someone's posts and stories from your feed without telling them.
async fn mute(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let target = find_user(&s, &username).await?;
    if target.id == user.id {
        return Err(AppError::BadRequest("You can't mute yourself".into()));
    }
    if block_state(&s, user.id, target.id).await?.1 {
        return Err(gone());
    }
    sqlx::query("INSERT INTO mutes (muter_id, muted_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .bind(user.id)
        .bind(target.id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "muted": true })))
}

async fn unmute(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let target = find_anyone(&s, &username).await?;
    sqlx::query("DELETE FROM mutes WHERE muter_id = $1 AND muted_id = $2")
        .bind(user.id)
        .bind(target)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "muted": false })))
}

async fn blocked_list(
    State(s): State<AppState>,
    user: AuthUser,
) -> AppResult<Json<Vec<UserSummary>>> {
    let list = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM blocks b JOIN users u ON u.id = b.blocked_id \
         WHERE b.blocker_id = $1 ORDER BY b.created_at DESC LIMIT 500"
    )))
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

async fn muted_list(
    State(s): State<AppState>,
    user: AuthUser,
) -> AppResult<Json<Vec<UserSummary>>> {
    let list = sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM mutes m JOIN users u ON u.id = m.muted_id \
         WHERE m.muter_id = $1 ORDER BY m.created_at DESC LIMIT 500"
    )))
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}
