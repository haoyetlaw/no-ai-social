//! Shared building blocks for posts: loading them with everything the app shows,
//! hashtags, cursors and the visibility check.
use std::collections::HashMap;

use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    error::{AppError, AppResult},
    models::UserSummary,
    state::AppState,
};

#[derive(Serialize, Clone, sqlx::FromRow)]
pub struct MediaView {
    pub id: Uuid,
    pub media_type: String,
    pub url: String,
    pub thumb_url: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub duration_ms: Option<i32>,
    /// Taken with Human's own camera, proven by a one-time capture ticket.
    #[sqlx(default)]
    pub captured_live: bool,
    /// What the file said about itself when it was uploaded: "generated" by AI, "edited" with AI, or
    /// "" when it didn't say, which proves nothing (see `ai_label.py` in the worker).
    #[sqlx(default)]
    pub ai_label: String,
    /// What the photo or video shows, written by the person who posted it.
    #[sqlx(default)]
    pub alt: String,
    /// Has subtitles. The lines themselves come from `/posts/{id}/subtitles`, when a video is played.
    #[sqlx(default)]
    pub subtitles: bool,
    /// Smaller versions, for slow connections, largest first: 480p of a video, 720p too of a long
    /// one, and a photo at most 800 pixels wide or high.
    #[sqlx(default)]
    pub variants: sqlx::types::Json<Vec<Variant>>,
}

/// One smaller version of a video or photo. `height` is its size in "p" (its short side).
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub struct Variant {
    pub height: i32,
    pub url: String,
}

/// One step behind a piece of work: a sketch, a draft, a work-in-progress shot.
#[derive(Serialize, Clone)]
pub struct ProcessStep {
    pub media: MediaView,
    pub note: String,
}

/// Someone who made the post with its author.
#[derive(Serialize, Clone)]
pub struct Credit {
    pub user: UserSummary,
    pub role: String,
    /// Not accepted yet. Only the author (and the person asked) see these.
    pub pending: bool,
}

#[derive(sqlx::FromRow)]
struct CreditRow {
    post_id: Uuid,
    role: String,
    pending: bool,
    #[sqlx(flatten)]
    user: UserSummary,
}

#[derive(sqlx::FromRow)]
struct ProcessRow {
    post_id: Uuid,
    note: String,
    #[sqlx(flatten)]
    media: MediaView,
}

#[derive(Serialize, Clone)]
pub struct PostView {
    pub id: Uuid,
    pub kind: String,
    pub caption: String,
    /// Long videos only.
    pub title: String,
    pub author: UserSummary,
    pub media: Vec<MediaView>,
    pub tagged: Vec<UserSummary>,
    pub like_count: i32,
    /// The author hides like counts; only they see the real number.
    pub likes_hidden: bool,
    pub comment_count: i32,
    pub repost_count: i32,
    pub share_count: i32,
    pub liked: bool,
    pub saved: bool,
    pub reposted: bool,
    /// The viewer turned off notifications about this post.
    pub alerts_off: bool,
    pub comments_disabled: bool,
    pub created_at: DateTime<Utc>,
    /// Only the author ever sees their drafts.
    pub draft: bool,
    /// When a scheduled draft goes out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub publish_at: Option<DateTime<Utc>>,
    pub pinned: bool,
    /// A reel its author keeps off the home feed. It still shows on their Reels tab.
    pub hidden_from_home: bool,
    /// Not shown to under-18s or visitors.
    pub adults_only: bool,
    /// A moderator decided that, so the author can't change it.
    pub adults_only_by_team: bool,
    /// Every photo in the post was taken with the in-app camera.
    pub shot_on_human: bool,
    /// The steps behind the work, oldest first.
    pub process: Vec<ProcessStep>,
    /// The people who made it with the author.
    pub credits: Vec<Credit>,
    /// The role the viewer has been asked to accept on this post, if any.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credit_request: Option<String>,
    /// Seconds each person must wait between comments here (0 = off).
    pub comment_cooldown: i32,
    /// "none", "disputed" (members think it may be AI-made) or "cleared" (checked by a moderator).
    pub ai_status: String,
    /// The creator's answer to a dispute.
    pub ai_response: String,
    /// Flags that count: see routes/human.rs.
    pub ai_flag_count: i64,
    /// The viewer flagged this post.
    pub ai_flagged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reposted_by: Option<UserSummary>,
    /// Words posts written in the app: how they were typed. The full log is at /posts/{id}/writing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub writing: Option<serde_json::Value>,
    /// Typed by hand: almost nothing pasted, at a human pace.
    pub typed_live: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub poll: Option<PollView>,
    /// The daily prompt this post answers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<PromptRef>,
    /// A quote post: the id of the post it quotes (kept even if that post is gone).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote_of: Option<Uuid>,
    /// The quoted post, when the viewer may still see it. Quotes inside it aren't loaded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quoted: Option<Box<PostView>>,
    /// How many published posts quote this one.
    pub quote_count: i64,
}

#[derive(Serialize, Clone)]
pub struct PromptRef {
    pub day: chrono::NaiveDate,
    pub text: String,
}

#[derive(Serialize, Clone)]
pub struct PollOption {
    pub text: String,
    /// Hidden (null) until the viewer votes, the poll closes, or for the author.
    pub votes: Option<i64>,
}

#[derive(Serialize, Clone)]
pub struct PollView {
    pub options: Vec<PollOption>,
    pub total: i64,
    pub closes_at: DateTime<Utc>,
    pub closed: bool,
    /// The option the viewer picked.
    pub voted: Option<i16>,
    pub results_visible: bool,
}

#[derive(sqlx::FromRow)]
struct PollRow {
    post_id: Uuid,
    options: Vec<String>,
    closes_at: DateTime<Utc>,
    counts: Vec<i64>,
    total: i64,
    mine: Option<i16>,
}

#[derive(sqlx::FromRow)]
struct PostRow {
    id: Uuid,
    kind: String,
    caption: String,
    title: String,
    like_count: i32,
    comment_count: i32,
    repost_count: i32,
    share_count: i32,
    comments_disabled: bool,
    created_at: DateTime<Utc>,
    status: String,
    publish_at: Option<DateTime<Utc>>,
    pinned: bool,
    hidden_from_home: bool,
    a_id: Uuid,
    a_username: String,
    a_display_name: String,
    a_avatar_url: Option<String>,
    a_is_private: bool,
    a_vouched: bool,
    a_badges: Vec<String>,
    ai_status: String,
    ai_response: String,
    ai_flag_count: i64,
    comment_cooldown: i32,
    hide_likes: bool,
    adults_only: bool,
    adults_only_by_team: bool,
    typed_live: bool,
    writing_summary: Option<serde_json::Value>,
    prompt_day: Option<chrono::NaiveDate>,
    prompt_text: Option<String>,
    quote_of: Option<Uuid>,
    quote_count: i64,
}

#[derive(sqlx::FromRow)]
struct PostMediaRow {
    post_id: Uuid,
    #[sqlx(flatten)]
    media: MediaView,
}

#[derive(sqlx::FromRow)]
struct TagRow {
    post_id: Uuid,
    #[sqlx(flatten)]
    user: UserSummary,
}

/// SQL condition: the viewer (`viewer`, a bind like `$1`, may be NULL for guests) may see
/// posts by the user joined as `u`. Same rule as the `can_see` SQL function, but written as
/// sub-queries Postgres runs once per query instead of a function call per row, which matters
/// for list queries that look at thousands of posts.
pub fn visible_author(viewer: &str) -> String {
    format!(
        "u.status = 'active' \
         AND (NOT u.is_private OR u.id = {viewer} \
              OR u.id IN (SELECT followee_id FROM follows WHERE follower_id = {viewer} AND status = 'accepted')) \
         AND u.id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id = {viewer} \
                          UNION ALL SELECT blocker_id FROM blocks WHERE blocked_id = {viewer})"
    )
}

/// SQL join: the author of each row, when they pass `conditions` on `u`. For lists that read a few
/// rows in order and stop. With a plain join Postgres expects these conditions to leave out nearly
/// everyone, and reads every account there is instead; OFFSET 0 makes it look up one at a time.
pub fn each_author(id: &str, conditions: &str) -> String {
    format!("CROSS JOIN LATERAL (SELECT u.follower_count FROM users u WHERE u.id = {id} AND {conditions} OFFSET 0) author")
}

/// SQL condition: the viewer hasn't muted `u`. For lists of things people didn't ask `u` for.
pub fn not_muted(viewer: &str) -> String {
    format!("u.id NOT IN (SELECT muted_id FROM mutes WHERE muter_id = {viewer})")
}

/// Nobody scrolls further than this. Adding a page to the biggest number there is would go wrong.
pub const LAST_OFFSET: i64 = 1_000_000;

/// SQL condition: the viewer is old enough for post `p`. Its author always is. (See migration 0250.)
pub fn old_enough(viewer: &str) -> String {
    format!("(NOT p.adults_only OR p.author_id = {viewer} OR (SELECT sees_adult_posts({viewer})))")
}

/// Loads posts by id, in the given order, dropping any the viewer may not see.
pub async fn hydrate(s: &AppState, viewer: Option<Uuid>, ids: &[Uuid]) -> AppResult<Vec<PostView>> {
    hydrate_level(s, viewer, ids, true).await
}

async fn hydrate_level(
    s: &AppState,
    viewer: Option<Uuid>,
    ids: &[Uuid],
    with_quotes: bool,
) -> AppResult<Vec<PostView>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let rows = sqlx::query_as::<_, PostRow>(sqlx::AssertSqlSafe(format!(
        "SELECT p.id, p.kind, p.caption, p.title, p.like_count, p.comment_count, p.repost_count, p.share_count, \
           p.comments_disabled, p.created_at, p.status, p.publish_at, p.pinned_at IS NOT NULL AS pinned, p.hidden_from_home, \
           u.id AS a_id, u.username::text AS a_username, u.display_name AS a_display_name, \
           u.avatar_url AS a_avatar_url, u.is_private AS a_is_private, (u.vouched_at IS NOT NULL) AS a_vouched, user_badges(u) AS a_badges, \
           p.ai_status, p.ai_response, (SELECT count(*) FROM ai_flags f WHERE f.post_id = p.id AND f.counted) AS ai_flag_count, p.comment_cooldown, u.hide_like_counts AS hide_likes, \
           p.adults_only, p.adults_only_by_team, p.typed_live, p.writing->'summary' AS writing_summary, p.prompt_day, dp.text AS prompt_text, p.quote_of, \
           (SELECT count(*) FROM posts q WHERE q.quote_of = p.id AND q.status = 'active') AS quote_count \
         FROM posts p JOIN users u ON u.id = p.author_id LEFT JOIN daily_prompts dp ON dp.day = p.prompt_day \
         WHERE p.id = ANY($1) AND {} AND {} \
           AND (p.status = 'active' OR (p.status = 'draft' AND p.author_id = $2))",
        visible_author("$2"),
        old_enough("$2")
    )))
    .bind(ids)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;

    let found: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let media = sqlx::query_as::<_, PostMediaRow>(
        "SELECT pm.post_id, m.id, m.media_type, m.url, m.thumb_url, m.width, m.height, m.duration_ms, m.captured_live, m.ai_label, m.variants, pm.alt, \
           pm.subtitles IS NOT NULL AS subtitles \
         FROM post_media pm JOIN media m ON m.id = pm.media_id WHERE pm.post_id = ANY($1) ORDER BY pm.position",
    )
    .bind(&found)
    .fetch_all(&s.db)
    .await?;
    let tags = sqlx::query_as::<_, TagRow>(
        "SELECT t.post_id, u.id, u.username::text AS username, u.display_name, u.avatar_url, u.is_private \
         FROM post_tags t JOIN users u ON u.id = t.user_id WHERE t.post_id = ANY($1) AND u.status = 'active'",
    )
    .bind(&found)
    .fetch_all(&s.db)
    .await?;

    // What the viewer has done to each post, in one round trip instead of four.
    let (mut liked, mut saved, mut reposted, mut ai_flagged) = (vec![], vec![], vec![], vec![]);
    let mut alerts_off = vec![];
    if let Some(v) = viewer {
        let marks: Vec<(Uuid, String)> = sqlx::query_as(
            "SELECT post_id, 'like' FROM likes WHERE user_id = $1 AND post_id = ANY($2) \
             UNION ALL SELECT post_id, 'save' FROM saves WHERE user_id = $1 AND post_id = ANY($2) \
             UNION ALL SELECT post_id, 'repost' FROM reposts WHERE user_id = $1 AND post_id = ANY($2) \
             UNION ALL SELECT post_id, 'alerts_off' FROM post_alerts_off WHERE user_id = $1 AND post_id = ANY($2) \
             UNION ALL SELECT post_id, 'flag' FROM ai_flags WHERE user_id = $1 AND post_id = ANY($2)",
        )
        .bind(v)
        .bind(&found)
        .fetch_all(&s.db)
        .await?;
        for (id, mark) in marks {
            match mark.as_str() {
                "like" => liked.push(id),
                "save" => saved.push(id),
                "repost" => reposted.push(id),
                "alerts_off" => alerts_off.push(id),
                _ => ai_flagged.push(id),
            }
        }
    }

    let process = sqlx::query_as::<_, ProcessRow>(
        "SELECT pp.post_id, pp.note, m.id, m.media_type, m.url, m.thumb_url, m.width, m.height, m.duration_ms, m.captured_live, m.ai_label, m.variants \
         FROM post_process pp JOIN media m ON m.id = pp.media_id WHERE pp.post_id = ANY($1) ORDER BY pp.position",
    )
    .bind(&found)
    .fetch_all(&s.db)
    .await?;
    let credit_rows = sqlx::query_as::<_, CreditRow>(
        "SELECT c.post_id, c.role, c.accepted_at IS NULL AS pending, u.id, u.username::text AS username, \
           u.display_name, u.avatar_url, u.is_private, (u.vouched_at IS NOT NULL) AS vouched, user_badges(u) AS badges \
         FROM post_credits c JOIN users u ON u.id = c.user_id JOIN posts p ON p.id = c.post_id \
         WHERE c.post_id = ANY($1) AND u.status = 'active' \
           AND (c.accepted_at IS NOT NULL OR p.author_id = $2 OR c.user_id = $2) \
         ORDER BY c.position",
    )
    .bind(&found)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    // Only words posts can have a poll.
    let words: Vec<Uuid> = rows
        .iter()
        .filter(|r| r.kind == "text")
        .map(|r| r.id)
        .collect();
    let polls = if words.is_empty() {
        vec![]
    } else {
        sqlx::query_as::<_, PollRow>(
        "SELECT p.post_id, p.options, p.closes_at, \
           ARRAY(SELECT count(v.user_id) FROM generate_series(0, cardinality(p.options) - 1) AS g(i) \
                 LEFT JOIN poll_votes v ON v.post_id = p.post_id AND v.choice = g.i GROUP BY g.i ORDER BY g.i) AS counts, \
           (SELECT count(*) FROM poll_votes v WHERE v.post_id = p.post_id) AS total, \
           (SELECT choice FROM poll_votes v WHERE v.post_id = p.post_id AND v.user_id = $2) AS mine \
         FROM polls p WHERE p.post_id = ANY($1)",
    )
    .bind(&words)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?
    };
    let quote_ids: Vec<Uuid> = if with_quotes {
        rows.iter().filter_map(|r| r.quote_of).collect()
    } else {
        vec![]
    };
    let quoted_by: HashMap<Uuid, PostView> = Box::pin(hydrate_level(s, viewer, &quote_ids, false))
        .await?
        .into_iter()
        .filter(|p| !p.draft)
        .map(|p| (p.id, p))
        .collect();
    let mut polls_by: HashMap<Uuid, PollRow> = polls.into_iter().map(|p| (p.post_id, p)).collect();
    let mut credits_by: HashMap<Uuid, Vec<Credit>> = HashMap::new();
    let mut asked: HashMap<Uuid, String> = HashMap::new();
    for c in credit_rows {
        if c.pending && Some(c.user.id) == viewer {
            asked.insert(c.post_id, c.role.clone());
        }
        credits_by.entry(c.post_id).or_default().push(Credit {
            user: c.user,
            role: c.role,
            pending: c.pending,
        });
    }
    let mut process_by: HashMap<Uuid, Vec<ProcessStep>> = HashMap::new();
    for p in process {
        process_by.entry(p.post_id).or_default().push(ProcessStep {
            media: p.media,
            note: p.note,
        });
    }
    let mut media_by: HashMap<Uuid, Vec<MediaView>> = HashMap::new();
    for m in media {
        media_by.entry(m.post_id).or_default().push(m.media);
    }
    let mut tags_by: HashMap<Uuid, Vec<UserSummary>> = HashMap::new();
    for t in tags {
        tags_by.entry(t.post_id).or_default().push(t.user);
    }
    let mut by_id: HashMap<Uuid, PostView> = rows
        .into_iter()
        .map(|r| {
            let id = r.id;
            let media = media_by.remove(&id).unwrap_or_default();
            let shot_on_human = !media.is_empty() && media.iter().all(|m| m.captured_live);
            let poll = polls_by.remove(&id).map(|p| {
                let closed = p.closes_at <= Utc::now();
                let visible = closed || p.mine.is_some() || viewer == Some(r.a_id);
                PollView {
                    options: p
                        .options
                        .into_iter()
                        .enumerate()
                        .map(|(i, text)| PollOption {
                            text,
                            votes: visible.then(|| p.counts.get(i).copied().unwrap_or(0)),
                        })
                        .collect(),
                    total: p.total,
                    closes_at: p.closes_at,
                    closed,
                    voted: p.mine,
                    results_visible: visible,
                }
            });
            let prompt = r.prompt_day.map(|day| PromptRef {
                day,
                text: r
                    .prompt_text
                    .clone()
                    .unwrap_or_else(|| crate::routes::prompts::built_in(day).to_string()),
            });
            (
                id,
                PostView {
                    id,
                    kind: r.kind,
                    caption: r.caption,
                    title: r.title,
                    author: UserSummary {
                        id: r.a_id,
                        username: r.a_username,
                        display_name: r.a_display_name,
                        avatar_url: r.a_avatar_url,
                        is_private: r.a_is_private,
                        vouched: r.a_vouched,
                        badges: r.a_badges,
                    },
                    media,
                    shot_on_human,
                    process: process_by.remove(&id).unwrap_or_default(),
                    credits: credits_by.remove(&id).unwrap_or_default(),
                    credit_request: asked.remove(&id),
                    comment_cooldown: r.comment_cooldown,
                    tagged: tags_by.remove(&id).unwrap_or_default(),
                    like_count: if r.hide_likes && viewer != Some(r.a_id) {
                        0
                    } else {
                        r.like_count
                    },
                    likes_hidden: r.hide_likes,
                    comment_count: r.comment_count,
                    repost_count: r.repost_count,
                    share_count: r.share_count,
                    liked: liked.contains(&id),
                    saved: saved.contains(&id),
                    reposted: reposted.contains(&id),
                    alerts_off: alerts_off.contains(&id),
                    comments_disabled: r.comments_disabled,
                    created_at: r.created_at,
                    draft: r.status == "draft",
                    publish_at: r.publish_at,
                    ai_status: r.ai_status,
                    ai_response: r.ai_response,
                    ai_flag_count: r.ai_flag_count,
                    ai_flagged: ai_flagged.contains(&id),
                    pinned: r.pinned,
                    hidden_from_home: r.hidden_from_home,
                    adults_only: r.adults_only,
                    adults_only_by_team: r.adults_only_by_team,
                    reposted_by: None,
                    writing: r.writing_summary,
                    typed_live: r.typed_live,
                    poll,
                    prompt,
                    quoted: r.quote_of.and_then(|q| {
                        if with_quotes {
                            quoted_by.get(&q).cloned().map(Box::new)
                        } else {
                            None
                        }
                    }),
                    quote_of: r.quote_of,
                    quote_count: r.quote_count,
                },
            )
        })
        .collect();
    Ok(ids.iter().filter_map(|id| by_id.remove(id)).collect())
}

/// Loads one post or answers 404 (also when the viewer may not see it).
/// A published post the viewer may see. Drafts count as not found, so nobody can
/// like, comment on, share or save one.
pub async fn one(s: &AppState, viewer: Option<Uuid>, id: Uuid) -> AppResult<PostView> {
    match one_or_draft(s, viewer, id).await? {
        p if p.draft => Err(AppError::NotFound("That post isn't available".into())),
        p => Ok(p),
    }
}

/// Like `one`, but the author also gets their own drafts.
pub async fn one_or_draft(s: &AppState, viewer: Option<Uuid>, id: Uuid) -> AppResult<PostView> {
    hydrate(s, viewer, &[id])
        .await?
        .pop()
        .ok_or_else(|| AppError::NotFound("That post isn't available".into()))
}

/// Chinese, Japanese, Thai and Lao: written without spaces between words, so a tag can follow
/// right after one.
pub fn no_spaces(c: char) -> bool {
    matches!(c, '\u{0E00}'..='\u{0EFF}' | '\u{3040}'..='\u{30FF}' | '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}' | '\u{20000}'..='\u{3FFFF}')
}

/// Hashtags in a caption, lower-cased, without the #. At most 30. The app links the same ones
/// (web/src/lib/links.js).
pub fn hashtags(caption: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let chars: Vec<char> = caption.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let starts = chars[i] == '#'
            && (i == 0
                || !(chars[i - 1].is_alphanumeric() || chars[i - 1] == '_')
                || no_spaces(chars[i - 1]));
        if starts {
            let mut j = i + 1;
            while j < chars.len() && (chars[j].is_alphanumeric() || chars[j] == '_') {
                j += 1;
            }
            let tag: String = chars[i + 1..j].iter().collect::<String>().to_lowercase();
            if !tag.is_empty() && tag.chars().count() <= 50 && !out.contains(&tag) {
                out.push(tag);
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out.truncate(30);
    out
}

/// @usernames mentioned in a caption or comment, lowercased, at most 20.
pub fn mentions(text: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    let chars: Vec<char> = text.chars().collect();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '.';
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' && (i == 0 || !word(chars[i - 1])) {
            let mut j = i + 1;
            while j < chars.len() && word(chars[j]) {
                j += 1;
            }
            let name: String = chars[i + 1..j]
                .iter()
                .collect::<String>()
                .trim_end_matches('.')
                .to_lowercase();
            if (3..=30).contains(&name.len()) && !out.contains(&name) {
                out.push(name);
            }
            i = j;
        } else {
            i += 1;
        }
    }
    out.truncate(20);
    out
}

/// Keyset cursor: "<microseconds>_<uuid>".
pub fn encode_cursor(at: DateTime<Utc>, id: Uuid) -> String {
    format!("{}_{}", at.timestamp_micros(), id)
}

pub fn decode_cursor(c: Option<&str>) -> AppResult<(DateTime<Utc>, Uuid)> {
    match c.filter(|c| !c.is_empty()) {
        None => Ok((
            Utc.with_ymd_and_hms(9999, 1, 1, 0, 0, 0)
                .single()
                .unwrap_or_else(Utc::now),
            Uuid::max(),
        )),
        Some(c) => {
            let bad = || AppError::BadRequest("Bad cursor".into());
            let (ts, id) = c.split_once('_').ok_or_else(bad)?;
            let ts: i64 = ts.parse().map_err(|_| bad())?;
            // Nothing here is from before 1970, and Postgres refuses the furthest dates.
            if ts < 0 {
                return Err(bad());
            }
            let at = Utc.timestamp_micros(ts).single().ok_or_else(bad)?;
            Ok((at, id.parse().map_err(|_| bad())?))
        }
    }
}

/// Whose profile `viewer` asks for something from, if they may see it.
pub async fn find_visible_user(
    s: &AppState,
    viewer: Option<Uuid>,
    username: &str,
) -> AppResult<Uuid> {
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        // To someone you've blocked, your account looks like it doesn't exist.
        "SELECT id, can_see($2, id) FROM users WHERE username = $1 AND status = 'active' \
           AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = users.id AND blocked_id = $2)",
    )
    .bind(username.trim())
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    match row {
        None => Err(AppError::NotFound("That account doesn't exist".into())),
        Some((_, false)) => Err(AppError::Forbidden("This account is private".into())),
        Some((id, true)) => Ok(id),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_mentions() {
        assert_eq!(
            mentions("hi @Maya_1 and @leo.park. not email@x.com @ab @maya_1"),
            vec!["maya_1", "leo.park"]
        );
    }

    #[test]
    fn finds_hashtags() {
        assert_eq!(
            hashtags("Sunset #Beach #beach and#not #café_2!"),
            vec!["beach", "café_2"]
        );
        assert!(hashtags("no tags here # alone").is_empty());
    }

    #[test]
    fn finds_hashtags_in_text_without_spaces() {
        assert_eq!(hashtags("今天放#风筝，真开心"), ["风筝"]);
        assert_eq!(hashtags("#风筝# 和#天空"), ["风筝", "天空"]);
        assert_eq!(hashtags("旅行#travel"), ["travel"]);
    }

    #[test]
    fn cursor_round_trip() {
        let at = Utc::now();
        let id = Uuid::now_v7();
        let (a, b) = decode_cursor(Some(&encode_cursor(at, id))).unwrap();
        assert_eq!((a.timestamp_micros(), b), (at.timestamp_micros(), id));
        assert!(decode_cursor(Some("junk")).is_err());
    }
}
