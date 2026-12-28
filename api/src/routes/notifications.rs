//! Activity notifications: likes, comments, follows, mentions, tags and reposts.
//!
//! Each person picks where every kind reaches them: the list (turning a kind off there
//! turns it off everywhere), a device notification, and an email summary. Opening the list
//! marks it "seen", which clears the badge; items stay unread until opened or marked read.

use std::{borrow::Cow, time::Duration};

use axum::{
    extract::{Path, Query, State},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content,
    error::{AppError, AppResult},
    guard, hub,
    lang::{self, put, Lang},
    mailer,
    models::{UserSummary, SUMMARY_COLUMNS},
    state::AppState,
};

const PAGE: i64 = 30;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/notifications", get(list))
        .route("/notifications/unread", get(unread))
        .route("/notifications/seen", post(mark_seen))
        .route("/notifications/read", post(mark_read))
        .route("/notifications/{id}", delete(remove))
        .route(
            "/posts/{id}/alerts-off",
            post(post_alerts_off).delete(post_alerts_on),
        )
        .route("/email/unsubscribe", post(unsubscribe))
}

/// The list's filter tabs and the kinds each one shows.
fn filter_kinds(filter: &str) -> Option<&'static [&'static str]> {
    match filter {
        "mentions" => Some(&["mention", "comment", "reply", "quote", "tag"]),
        "likes" => Some(&["like", "comment_like", "repost"]),
        "people" => Some(&[
            "follow",
            "follow_request",
            "follow_accept",
            "vouch",
            "met",
            "credit",
            "credit_accept",
            "post",
        ]),
        _ => None,
    }
}

/// What a notification points at.
#[derive(Clone, Copy, Default)]
pub struct Target {
    pub post: Option<Uuid>,
    pub comment: Option<Uuid>,
}

/// Records a notification for `user` and pushes a live nudge to them, unless it's about a post
/// they can't see (someone mentioned on a private account's post, for example).
/// Never fails the request that caused it: problems are only logged.
pub async fn notify(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) {
    if user != actor {
        save(s, user, actor, kind, t).await;
    }
}

/// Tells someone news about their own post that isn't from another member, such as that members
/// think it may be AI-made. It carries no name but their own.
pub async fn notify_own(s: &AppState, author: Uuid, kind: &str, post: Uuid) {
    let t = Target {
        post: Some(post),
        ..Default::default()
    };
    save(s, author, author, kind, t).await;
}

pub async fn retract_own(s: &AppState, author: Uuid, kind: &str, post: Uuid) {
    let t = Target {
        post: Some(post),
        ..Default::default()
    };
    retract(s, author, author, kind, t).await;
}

/// News someone still gets about a post they turned notifications off for: it asks them something,
/// or is about how the post is marked.
const ALWAYS_TOLD: &[&str] = &["credit", "credit_accept", "ai_disputed", "ai_cleared"];

/// Kinds that "only from people I follow" keeps off the device when they come from anyone else.
const FROM_ANYONE: &[&str] = &[
    "like",
    "comment",
    "reply",
    "comment_like",
    "repost",
    "quote",
    "mention",
    "tag",
    "follow",
];

async fn save(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) {
    let id = Uuid::now_v7();
    // `push`: whether the person wants a device notification for this right now.
    let res: Result<Option<(bool, String, String)>, _> = sqlx::query_as(
        "WITH r AS (SELECT u.id, u.notify_push_off, u.notify_from, is_quiet(u) AS quiet FROM users u \
                    WHERE u.id = $2 AND u.status = 'active' AND NOT ($4 = ANY(u.notify_off)) \
                      AND ($5::uuid IS NULL OR $4 = ANY($7) OR NOT EXISTS (SELECT 1 FROM post_alerts_off o \
                           WHERE o.user_id = $2 AND (o.post_id = $5 \
                             OR ($4 = 'quote' AND o.post_id = (SELECT quote_of FROM posts WHERE id = $5)))))), \
              ins AS (INSERT INTO notifications (id, user_id, actor_id, kind, post_id, comment_id) \
                      SELECT $1,$2,$3,$4,$5,$6 FROM r WHERE NOT is_blocked($2, $3) \
                        AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM posts p WHERE p.id = $5 AND can_see($2, p.author_id) \
                             AND (NOT p.adults_only OR p.author_id = $2 OR sees_adult_posts($2)))) \
                      ON CONFLICT DO NOTHING RETURNING id) \
         SELECT NOT ($4 = ANY(r.notify_push_off)) AND NOT r.quiet \
                AND NOT EXISTS (SELECT 1 FROM mutes m WHERE m.muter_id = $2 AND m.muted_id = $3) \
                AND (r.notify_from = 'everyone' OR NOT ($4 = ANY($8)) OR EXISTS (SELECT 1 FROM follows f \
                     WHERE f.follower_id = $2 AND f.followee_id = $3 AND f.status = 'accepted')), \
                a.username::text, a.display_name \
         FROM ins, r, users a WHERE a.id = $3",
    )
    .bind(id)
    .bind(user)
    .bind(actor)
    .bind(kind)
    .bind(t.post)
    .bind(t.comment)
    .bind(ALWAYS_TOLD)
    .bind(FROM_ANYONE)
    .fetch_optional(&s.db)
    .await;
    match res {
        Ok(Some((wanted, username, display_name))) => {
            let others = if wanted && !just_pushed(s, user, actor, kind, t).await {
                worth_a_buzz(s, user, kind, t).await
            } else {
                None
            };
            let alert = others.map(|n| Alert::new(kind, actor, &username, t, n));
            let event = json!({
                "type": "notification",
                "id": id,
                "kind": kind,
                "actor": { "username": username, "display_name": display_name },
                "post_id": t.post,
                "comment_id": t.comment,
                "push": alert.is_some(),
                "others": alert.as_ref().map_or(0, |a| a.others),
                "url": alert.as_ref().map(|a| &a.url),
                "tag": alert.as_ref().map(|a| &a.tag),
            });
            hub::publish(s, &[user], &event).await;
            if let Some(alert) = alert {
                crate::push::activity(s, user, username, kind, alert);
            }
        }
        Ok(None) => {}
        Err(e) => tracing::warn!("notification not saved: {e}"),
    }
}

/// What a device shows about a notification, and where tapping it leads.
pub struct Alert {
    /// How many more people did the same since the person last looked.
    pub others: i64,
    pub url: String,
    /// A new alert takes the place of the one with the same tag. The post's id is in it, so the app
    /// can take the alert away once the post is opened.
    pub tag: String,
}

impl Alert {
    fn new(kind: &str, actor: Uuid, username: &str, t: Target, others: i64) -> Self {
        let url = match (t.post, t.comment) {
            (Some(p), Some(c)) => format!("/p/{p}?c={c}"),
            (Some(p), None) => format!("/p/{p}"),
            // Requests are answered in the list, not on the profile of whoever asks.
            _ if kind == "follow_request" || others > 0 => "/activity?f=people".into(),
            _ => format!("/{username}"),
        };
        let mut tag = format!("activity-{kind}");
        for id in [t.post, t.comment.filter(|_| kind != "comment")]
            .into_iter()
            .flatten()
        {
            tag.push_str(&format!("-{id}"));
        }
        if t.post.is_none() && steps(kind).is_none() {
            tag.push_str(&format!("-{actor}"));
        }
        Self { others, url, tag }
    }
}

/// Kinds that pile up, and how many there have to be for the device to buzz again. Each comment says
/// something, so the first few all do.
fn steps(kind: &str) -> Option<&'static [i64]> {
    match kind {
        "comment" => Some(&[1, 2, 3, 4, 5, 7, 10, 15, 25, 50, 100, 250, 500, 1000]),
        "like" | "comment_like" | "repost" | "follow" | "follow_request" => {
            Some(&[1, 2, 3, 5, 10, 25, 50, 100, 250, 500, 1000])
        }
        _ => None,
    }
}

/// Whether a pile of `count` is worth another buzz after the one at `last`. Fewer than last time
/// means the person has read some since.
fn again(steps: &[i64], last: i64, count: i64) -> bool {
    count < last
        || steps
            .iter()
            .find(|n| **n > last)
            .is_some_and(|n| count >= *n)
}

/// Counting stops here: nobody needs the exact number on their lock screen.
const BIGGEST_PILE: i64 = 1000;
const PILE_SECS: u64 = 86400;

fn pile_key(user: Uuid, kind: &str, t: Target) -> String {
    let about = t.comment.filter(|_| kind != "comment").or(t.post);
    format!("pile:{user}:{kind}:{}", about.unwrap_or_default())
}

/// Whether the device should buzz, and how many other people the alert stands for. A busy post
/// buzzes at the first few likes and then ever more rarely, until the person has looked. After a
/// day it may buzz again.
async fn worth_a_buzz(s: &AppState, user: Uuid, kind: &str, t: Target) -> Option<i64> {
    let Some(steps) = steps(kind) else {
        return Some(0);
    };
    let counted: Result<(i64, i64, i64), _> = sqlx::query_as(
        "SELECT count(*), count(DISTINCT n.actor_id), \
                coalesce((SELECT extract(epoch FROM notifications_seen_at) * 1000 FROM users WHERE id = $1), 0)::bigint \
         FROM (SELECT actor_id FROM notifications \
               WHERE user_id = $1 AND kind = $2 AND read_at IS NULL \
                 AND post_id IS NOT DISTINCT FROM $3 AND ($2 = 'comment' OR comment_id IS NOT DISTINCT FROM $4) \
                 AND created_at > coalesce((SELECT notifications_seen_at FROM users WHERE id = $1), '-infinity') \
                 AND (comment_id IS NULL OR EXISTS (SELECT 1 FROM comments c \
                      WHERE c.id = comment_id AND c.status = 'active' AND c.hidden = '')) \
               ORDER BY created_at DESC LIMIT $5) n",
    )
    .bind(user)
    .bind(kind)
    .bind(t.post)
    .bind(t.comment)
    .bind(BIGGEST_PILE)
    .fetch_one(&s.db)
    .await;
    let (count, people, seen) = match counted {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("notifications not counted: {e}");
            return Some(0);
        }
    };
    let mut r = s.redis.clone();
    // Opening the list starts every pile again.
    let key = format!("{}:{seen}", pile_key(user, kind, t));
    let mut get = redis::cmd("GET");
    get.arg(&key);
    let last = guard::optional(get.query_async::<Option<i64>>(&mut r))
        .await
        .flatten()
        .unwrap_or(0);
    if !again(steps, last, count) {
        return None;
    }
    let mut set = redis::cmd("SET");
    set.arg(&key).arg(count).arg("EX").arg(PILE_SECS);
    guard::optional(set.query_async::<()>(&mut r)).await;
    Some((people - 1).max(0))
}

/// Whether the same thing happened within the last hour. Liking, unliking and liking
/// again puts the notification back in the list, but doesn't make the phone buzz twice.
async fn just_pushed(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) -> bool {
    if !matches!(
        kind,
        "like" | "comment_like" | "follow" | "follow_request" | "repost" | "ai_disputed"
    ) {
        return false;
    }
    let about = t.comment.or(t.post).unwrap_or_default();
    let mut r = s.redis.clone();
    let mut cmd = redis::cmd("SET");
    cmd.arg(format!("pushed:{kind}:{actor}:{user}:{about}"))
        .arg(1)
        .arg("NX")
        .arg("EX")
        .arg(3600);
    guard::optional(cmd.query_async::<Option<String>>(&mut r))
        .await
        .is_some_and(|set| set.is_none())
}

/// Removes a notification when the action is undone (unlike, unfollow, cancelled request).
pub async fn retract(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) {
    let res = sqlx::query(
        "DELETE FROM notifications WHERE user_id = $1 AND actor_id = $2 AND kind = $3 \
         AND post_id IS NOT DISTINCT FROM $4 AND comment_id IS NOT DISTINCT FROM $5",
    )
    .bind(user)
    .bind(actor)
    .bind(kind)
    .bind(t.post)
    .bind(t.comment)
    .execute(&s.db)
    .await;
    if let Err(e) = res {
        tracing::warn!("notification not removed: {e}");
    }
}

/// Notifies everyone @mentioned in `text` who exists and is active, except people in `skip`
/// (already told about this action another way, such as the post's author getting "comment").
pub async fn notify_mentions(s: &AppState, actor: Uuid, text: &str, t: Target, skip: &[Uuid]) {
    let names = content::mentions(text);
    if names.is_empty() {
        return;
    }
    // Each person's mention setting decides who may notify them this way.
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM users u WHERE username = ANY($1::citext[]) AND status = 'active' \
         AND (u.mention_policy = 'everyone' OR (u.mention_policy = 'following' AND EXISTS \
              (SELECT 1 FROM follows f WHERE f.follower_id = u.id AND f.followee_id = $2 AND f.status = 'accepted')))",
    )
    .bind(&names)
    .bind(actor)
    .fetch_all(&s.db)
    .await
    .unwrap_or_default();
    for id in ids.into_iter().filter(|id| !skip.contains(id)) {
        notify(s, id, actor, "mention", t).await;
    }
}

/// Tells followers who asked to hear about this person's posts. Runs in the background: posting
/// doesn't wait for it. Anyone the post already reached another way (tagged, mentioned, quoted)
/// isn't told twice.
pub fn notify_followers(s: &AppState, author: Uuid, post: Uuid) {
    let s = s.clone();
    tokio::spawn(async move {
        let ids: Vec<Uuid> = match sqlx::query_scalar(
            "SELECT f.follower_id FROM follows f \
             WHERE f.followee_id = $1 AND f.notify_posts AND f.status = 'accepted' \
               AND NOT EXISTS (SELECT 1 FROM mutes m WHERE m.muter_id = f.follower_id AND m.muted_id = $1) \
               AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.post_id = $2 AND n.user_id = f.follower_id)",
        )
        .bind(author)
        .bind(post)
        .fetch_all(&s.db)
        .await
        {
            Ok(ids) => ids,
            Err(e) => {
                tracing::warn!("followers not told about a post: {e}");
                return;
            }
        };
        let target = Target {
            post: Some(post),
            comment: None,
        };
        for id in ids {
            notify(&s, id, author, "post", target).await;
        }
    });
}

#[derive(Deserialize)]
struct ListQ {
    cursor: Option<String>,
    /// all (default), unread, mentions, likes or people.
    filter: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Row {
    /// Aliased: the actor's columns below bring their own `id`, which would win.
    #[sqlx(rename = "notification_id")]
    id: Uuid,
    kind: String,
    created_at: DateTime<Utc>,
    read_at: Option<DateTime<Utc>>,
    post_id: Option<Uuid>,
    post_kind: Option<String>,
    post_caption: Option<String>,
    post_thumb: Option<String>,
    post_alerts_off: bool,
    comment_id: Option<Uuid>,
    comment_body: Option<String>,
    ticket_id: Option<Uuid>,
    ticket_number: Option<i64>,
    ticket_subject: Option<String>,
    ticket_status: Option<String>,
    i_follow_actor: Option<String>,
    #[sqlx(flatten)]
    actor: UserSummary,
}

#[derive(Serialize)]
struct NotificationView {
    id: Uuid,
    kind: String,
    actor: UserSummary,
    created_at: DateTime<Utc>,
    read: bool,
    post: Option<Value>,
    comment: Option<Value>,
    /// For support notifications: the ticket they're about.
    ticket: Option<Value>,
    /// "none", "pending" or "accepted": lets the list show a Follow back button.
    follow_status: String,
}

async fn list(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<ListQ>,
) -> AppResult<Json<Value>> {
    let (at, id) = content::decode_cursor(q.cursor.as_deref())?;
    let filter = q.filter.as_deref().unwrap_or("all");
    let kinds: Option<Vec<String>> =
        filter_kinds(filter).map(|k| k.iter().map(|x| x.to_string()).collect());
    let unread_only = filter == "unread";
    let rows: Vec<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT n.id AS notification_id, n.kind, n.created_at, n.read_at, \
                p.id AS post_id, p.kind AS post_kind, left(p.caption, 120) AS post_caption, \
                (SELECT coalesce(m.thumb_url, m.url) FROM post_media pm JOIN media m ON m.id = pm.media_id \
                  WHERE pm.post_id = p.id ORDER BY pm.position LIMIT 1) AS post_thumb, \
                EXISTS (SELECT 1 FROM post_alerts_off o WHERE o.user_id = $1 AND o.post_id = p.id) AS post_alerts_off, \
                c.id AS comment_id, left(c.body, 120) AS comment_body, \
                t.id AS ticket_id, t.number AS ticket_number, t.subject AS ticket_subject, t.status AS ticket_status, \
                (SELECT f.status FROM follows f WHERE f.follower_id = $1 AND f.followee_id = n.actor_id) AS i_follow_actor, \
                {SUMMARY_COLUMNS} \
         FROM notifications n \
         JOIN users u ON u.id = n.actor_id AND u.status = 'active' \
         LEFT JOIN posts p ON p.id = n.post_id AND p.status = 'active' \
           AND EXISTS (SELECT 1 FROM users u WHERE u.id = p.author_id AND {}) AND {} \
         LEFT JOIN comments c ON c.id = n.comment_id AND c.status = 'active' AND (c.hidden = '' OR c.author_id = $1) \
         LEFT JOIN support_tickets t ON t.id = n.ticket_id \
         WHERE n.user_id = $1 AND (n.created_at, n.id) < ($2, $3) \
           AND ($5::text[] IS NULL OR n.kind = ANY($5)) AND (NOT $6 OR n.read_at IS NULL) \
           AND (n.post_id IS NULL OR p.id IS NOT NULL) \
           AND (n.comment_id IS NULL OR c.id IS NOT NULL) \
         ORDER BY n.created_at DESC, n.id DESC LIMIT $4",
        content::visible_author("$1"),
        content::old_enough("$1")
    )))
    .bind(user.id)
    .bind(at)
    .bind(id)
    .bind(PAGE)
    .bind(kinds)
    .bind(unread_only)
    .fetch_all(&s.db)
    .await?;
    let next = (rows.len() as i64 == PAGE)
        .then(|| {
            rows.last()
                .map(|r| content::encode_cursor(r.created_at, r.id))
        })
        .flatten();
    let items: Vec<NotificationView> = rows
        .into_iter()
        .map(|r| NotificationView {
            id: r.id,
            kind: r.kind,
            created_at: r.created_at,
            read: r.read_at.is_some(),
            post: r.post_id.map(|id| {
                json!({ "id": id, "kind": r.post_kind, "caption": r.post_caption, "thumb_url": r.post_thumb, "alerts_off": r.post_alerts_off })
            }),
            comment: r
                .comment_id
                .map(|id| json!({ "id": id, "body": r.comment_body })),
            ticket: r.ticket_id.map(|id| {
                json!({ "id": id, "number": r.ticket_number, "subject": r.ticket_subject, "status": r.ticket_status })
            }),
            follow_status: r.i_follow_actor.unwrap_or_else(|| "none".into()),
            actor: r.actor,
        })
        .collect();
    Ok(Json(json!({ "items": items, "next_cursor": next })))
}

/// Only the newest unread ones are counted. The app shows "99+" long before this, and someone
/// popular can have many thousands.
const MOST_COUNTED: i64 = 200;

/// `count`: new since the list was last opened (the badge). `unread`: not yet read, in all
/// and per filter tab.
async fn unread(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let (count, unread, mentions, likes, people): (i64, i64, i64, i64, i64) = sqlx::query_as(
        sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FILTER (WHERE n.created_at > coalesce(me.notifications_seen_at, '-infinity')), \
                    count(*), \
                    count(*) FILTER (WHERE n.kind = ANY($2)), \
                    count(*) FILTER (WHERE n.kind = ANY($3)), \
                    count(*) FILTER (WHERE n.kind = ANY($4)) \
             FROM (SELECT * FROM notifications WHERE user_id = $1 AND read_at IS NULL \
                   ORDER BY created_at DESC LIMIT {MOST_COUNTED}) n \
             JOIN users me ON me.id = $1 \
             JOIN users a ON a.id = n.actor_id AND a.status = 'active' \
             LEFT JOIN posts p ON p.id = n.post_id AND p.status = 'active' AND {} \
             LEFT JOIN users u ON u.id = p.author_id AND {} \
             LEFT JOIN comments c ON c.id = n.comment_id AND c.status = 'active' AND (c.hidden = '' OR c.author_id = $1) \
             WHERE (n.post_id IS NULL OR u.id IS NOT NULL) AND (n.comment_id IS NULL OR c.id IS NOT NULL)",
            content::old_enough("$1"),
            content::visible_author("$1")
        )),
    )
    .bind(user.id)
    .bind(filter_kinds("mentions").unwrap_or_default())
    .bind(filter_kinds("likes").unwrap_or_default())
    .bind(filter_kinds("people").unwrap_or_default())
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({
        "count": count,
        "unread": unread,
        "by_filter": { "mentions": mentions, "likes": likes, "people": people },
    })))
}

/// Opening the list: clears the badge, leaves items unread.
async fn mark_seen(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    sqlx::query("UPDATE users SET notifications_seen_at = now() WHERE id = $1")
        .bind(user.id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "count": 0 })))
}

#[derive(Deserialize, Default)]
struct ReadBody {
    /// Only these; all when left out.
    ids: Option<Vec<Uuid>>,
    /// Only the ones about this post, such as when it's opened.
    post: Option<Uuid>,
    /// false marks them unread again.
    #[serde(default = "yes")]
    read: bool,
}

fn yes() -> bool {
    true
}

async fn mark_read(
    State(s): State<AppState>,
    user: AuthUser,
    body: Option<Json<ReadBody>>,
) -> AppResult<Json<Value>> {
    let b = body.map(|Json(b)| b).unwrap_or(ReadBody {
        ids: None,
        post: None,
        read: true,
    });
    if b.ids.as_ref().is_some_and(|ids| ids.len() > 500) {
        return Err(AppError::BadRequest("Too many at once".into()));
    }
    let some = b.ids.is_some() || b.post.is_some();
    let changed: Vec<(String, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "WITH done AS (UPDATE notifications SET read_at = CASE WHEN $3 THEN now() END \
            WHERE user_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2)) AND ($4::uuid IS NULL OR post_id = $4) \
              AND (read_at IS NULL) = $3 \
            RETURNING kind, post_id, comment_id) \
         SELECT DISTINCT kind, post_id, CASE WHEN kind <> 'comment' THEN comment_id END FROM done WHERE $5",
    )
    .bind(user.id)
    .bind(&b.ids)
    .bind(b.read)
    .bind(b.post)
    .bind(some && b.read)
    .fetch_all(&s.db)
    .await?;
    if some {
        start_piles_again(&s, user.id, &changed).await;
    } else {
        sqlx::query("UPDATE users SET notifications_seen_at = now() WHERE id = $1")
            .bind(user.id)
            .execute(&s.db)
            .await?;
    }
    Ok(Json(json!({ "ok": true })))
}

/// The next like on a post someone has just looked at is news again.
async fn start_piles_again(
    s: &AppState,
    user: Uuid,
    read: &[(String, Option<Uuid>, Option<Uuid>)],
) {
    let piles: Vec<_> = read
        .iter()
        .filter(|(kind, ..)| steps(kind).is_some())
        .collect();
    if piles.is_empty() {
        return;
    }
    let seen: i64 = sqlx::query_scalar(
        "SELECT coalesce(extract(epoch FROM notifications_seen_at) * 1000, 0)::bigint FROM users WHERE id = $1",
    )
    .bind(user)
    .fetch_one(&s.db)
    .await
    .unwrap_or_default();
    let mut del = redis::cmd("DEL");
    for (kind, post, comment) in piles {
        let t = Target {
            post: *post,
            comment: *comment,
        };
        del.arg(format!("{}:{seen}", pile_key(user, kind, t)));
    }
    let mut r = s.redis.clone();
    guard::optional(del.query_async::<()>(&mut r)).await;
}

/// Turns notifications about one post off, or on again: likes, comments, replies and mentions there.
async fn post_alerts_off(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    content::one(&s, Some(user.id), id).await?;
    sqlx::query(
        "INSERT INTO post_alerts_off (user_id, post_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    )
    .bind(user.id)
    .bind(id)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "alerts_off": true })))
}

async fn post_alerts_on(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM post_alerts_off WHERE user_id = $1 AND post_id = $2")
        .bind(user.id)
        .bind(id)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "alerts_off": false })))
}

async fn remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let r = sqlx::query("DELETE FROM notifications WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    if r.rows_affected() == 0 {
        return Err(AppError::NotFound("Notification not found".into()));
    }
    Ok(Json(json!({ "ok": true })))
}

/* ---------- Email summary ---------- */

/// One line of the email summary, with room for the person's name.
fn digest_phrase(l: Lang, kind: &str) -> &'static str {
    match kind {
        "like" => l.tr("@{name} liked your post"),
        "comment" => l.tr("@{name} commented on your post"),
        "reply" => l.tr("@{name} replied to your comment"),
        "comment_like" => l.tr("@{name} liked your comment"),
        "follow" => l.tr("@{name} started following you"),
        "follow_request" => l.tr("@{name} asked to follow you"),
        "follow_accept" => l.tr("@{name} accepted your follow request"),
        "mention" => l.tr("@{name} mentioned you"),
        "tag" => l.tr("@{name} tagged you in a post"),
        "repost" => l.tr("@{name} reposted your post"),
        "vouch" => l.tr("@{name} vouched that you're a real person"),
        "credit" => l.tr("@{name} credited you on a post"),
        "credit_accept" => l.tr("@{name} accepted your credit"),
        "met" => l.tr("@{name} confirmed you met in person"),
        "quote" => l.tr("@{name} quoted your post"),
        "post" => l.tr("@{name} shared a new post"),
        "ai_disputed" => l.tr("Members think a post of yours may be AI-made"),
        "ai_cleared" => l.tr("A moderator checked your post and found no sign of AI"),
        _ => l.tr("@{name} did something on your posts"),
    }
}

/// What a summary is made of.
#[derive(Default)]
pub struct Digest {
    /// (actor, kind), newest first; the first few of `total`.
    pub lines: Vec<(String, String)>,
    pub total: i64,
    /// (author, how many posts), most recent first; the first few of `posters`.
    pub posts: Vec<(String, i64)>,
    pub posters: i64,
}

fn people_posted(l: Lang, posts: &[(String, i64)], posters: i64) -> String {
    let names: Vec<String> = posts.iter().take(3).map(|(w, _)| format!("@{w}")).collect();
    let others = posters - names.len() as i64;
    match (names.as_slice(), others) {
        (names, n) if n > 0 => l.fill(
            if n == 1 {
                "{names} and {n} other"
            } else {
                "{names} and {n} others"
            },
            &[("names", &names.join(", ")), ("n", &n.to_string())],
        ),
        ([one], _) => one.clone(),
        ([rest @ .., last], _) => l.fill(
            "{names} and {last}",
            &[("names", &rest.join(", ")), ("last", last)],
        ),
        ([], _) => String::new(),
    }
}

/// Builds the summary email: what happened to you, then who you follow has posted.
pub fn digest_template(l: Lang, d: &Digest, period: &str) -> mailer::Template {
    let mut intro: Vec<String> = Vec::new();
    if !d.lines.is_empty() {
        let shown: Vec<String> = d
            .lines
            .iter()
            .take(6)
            .map(|(who, kind)| format!("{}.", put(digest_phrase(l, kind), &[("name", who)])))
            .collect();
        intro.push(l.fill(
            if period == "daily" {
                "Here's what you missed on Human today: {list}"
            } else {
                "Here's what you missed on Human this week: {list}"
            },
            &[("list", &shown.join(" "))],
        ));
        let more = d.total - shown.len() as i64;
        if more > 0 {
            intro.push(l.fill("And {n} more.", &[("n", &more.to_string())]));
        }
    }
    let who = people_posted(l, &d.posts, d.posters);
    if !d.posts.is_empty() {
        let count: i64 = d.posts.iter().map(|(_, n)| n).sum();
        intro.push(l.fill(
            if d.posters == 1 && count == 1 {
                "{who} shared a new post since you were last here."
            } else {
                "{who} shared new posts since you were last here."
            },
            &[("who", &who)],
        ));
    }
    let only_posts = d.lines.is_empty();
    mailer::Template {
        kind: "notification_digest",
        lang: l,
        subject: Cow::Owned(if only_posts {
            l.fill("{who} posted on Human", &[("who", &who)])
        } else if d.total == 1 {
            l.tr("You have 1 new notification on Human").into()
        } else {
            l.fill(
                "You have {n} new notifications on Human",
                &[("n", &d.total.to_string())],
            )
        }),
        intro: Cow::Owned(intro.join(" ")),
        button: Cow::Borrowed(if only_posts {
            l.tr("See what's new")
        } else {
            l.tr("See your notifications")
        }),
        outro: Cow::Borrowed(l.tr(
            "You get this because email summaries are on. Change how often, or turn them off, in Settings, Notifications.",
        )),
    }
}

/// Unread notifications that belong in `u`'s summary: kinds they want by email, newer than
/// their last summary and last look at the list. New posts are counted on their own.
const DIGEST_NOTIFICATIONS: &str = "FROM notifications n \
     JOIN users a ON a.id = n.actor_id AND a.status = 'active' \
     WHERE n.user_id = u.id AND n.read_at IS NULL AND n.kind <> 'post' AND n.ticket_id IS NULL \
       AND NOT (n.kind = ANY(u.notify_email_off)) \
       AND (n.post_id IS NULL OR EXISTS (SELECT 1 FROM posts p WHERE p.id = n.post_id AND p.status = 'active' \
         AND (NOT p.adults_only OR p.author_id = u.id OR sees_adult_posts(u.id)))) \
       AND (n.comment_id IS NULL OR EXISTS (SELECT 1 FROM comments c WHERE c.id = n.comment_id AND c.status = 'active' \
         AND (c.hidden = '' OR c.author_id = u.id)))";

/// Posts by people `u` follows and hasn't muted, unless they turned that off. Only for someone
/// who has been away a day, and only what's newer than their last visit. A session is
/// forgotten after 60 days unused, so these stop for people who have left for good.
const DIGEST_POSTS: &str =
    "FROM (SELECT max(last_seen) AS at FROM sessions WHERE user_id = u.id) seen \
     JOIN follows f ON f.follower_id = u.id AND f.status = 'accepted' \
     JOIN users a ON a.id = f.followee_id AND a.status = 'active' \
     JOIN posts p ON p.author_id = a.id AND p.status = 'active' AND p.created_at > seen.at \
       AND (NOT p.adults_only OR sees_adult_posts(u.id)) \
     WHERE seen.at < now() - interval '1 day' \
       AND NOT ('post' = ANY(u.notify_email_off)) AND NOT ('post' = ANY(u.notify_off)) \
       AND NOT EXISTS (SELECT 1 FROM mutes m WHERE m.muter_id = u.id AND m.muted_id = a.id)";

/// Every 10 minutes, emails a summary to people whose daily or weekly summary is due and
/// who have unread notifications of the kinds they want by email, or new posts to catch up on. Claims each person with
/// SKIP LOCKED, so several API instances never send the same summary twice.
pub fn spawn_digest(s: AppState) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(600));
        loop {
            tick.tick().await;
            if let Err(e) = send_due_digests(&s).await {
                tracing::warn!("notification summaries failed: {e}");
            }
        }
    });
}

async fn send_due_digests(s: &AppState) -> AppResult<()> {
    #[derive(sqlx::FromRow)]
    struct Due {
        id: Uuid,
        email: String,
        display_name: String,
        email_digest: String,
        since: DateTime<Utc>,
        last_sent: DateTime<Utc>,
    }
    let since = "greatest(coalesce(u.email_digest_sent_at, u.created_at), coalesce(u.notifications_seen_at, '-infinity'))";
    let last_sent = "coalesce(u.email_digest_sent_at, u.created_at)";
    let due: Vec<Due> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "WITH due AS ( \
            SELECT u.id, {since} AS since, {last_sent} AS last_sent \
            FROM users u \
            WHERE u.email_digest <> 'off' AND u.status = 'active' AND u.email IS NOT NULL AND u.email_verified_at IS NOT NULL \
              AND {last_sent} < now() - CASE u.email_digest WHEN 'daily' THEN interval '1 day' ELSE interval '7 days' END \
              AND (u.notify_paused_until IS NULL OR u.notify_paused_until < now()) \
              AND (EXISTS (SELECT 1 {DIGEST_NOTIFICATIONS} AND n.created_at > {since}) \
                   OR EXISTS (SELECT 1 {DIGEST_POSTS} AND p.created_at > {last_sent})) \
            ORDER BY u.email_digest_sent_at NULLS FIRST LIMIT 200 FOR UPDATE SKIP LOCKED) \
         UPDATE users u SET email_digest_sent_at = now() FROM due WHERE u.id = due.id \
         RETURNING u.id, u.email::text AS email, u.display_name, u.email_digest, due.since, due.last_sent"
    )))
    .fetch_all(&s.db)
    .await?;
    for d in due {
        let lines: Vec<(String, String, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "SELECT x.* FROM users u CROSS JOIN LATERAL ( \
                SELECT a.username::text, n.kind, count(*) OVER () {DIGEST_NOTIFICATIONS} AND n.created_at > $2 \
                ORDER BY n.created_at DESC LIMIT 6) x WHERE u.id = $1"
        )))
        .bind(d.id)
        .bind(d.since)
        .fetch_all(&s.db)
        .await?;
        let posts: Vec<(String, i64, i64)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "SELECT x.* FROM users u CROSS JOIN LATERAL ( \
                SELECT a.username::text, count(*), count(*) OVER () {DIGEST_POSTS} AND p.created_at > $2 \
                GROUP BY a.id, a.username ORDER BY max(p.created_at) DESC LIMIT 3) x WHERE u.id = $1"
        )))
        .bind(d.id)
        .bind(d.last_sent)
        .fetch_all(&s.db)
        .await?;
        if lines.is_empty() && posts.is_empty() {
            continue;
        }
        let digest = Digest {
            total: lines.first().map_or(0, |l| l.2),
            posters: posts.first().map_or(0, |p| p.2),
            lines: lines
                .into_iter()
                .map(|(who, kind, _)| (who, kind))
                .collect(),
            posts: posts.into_iter().map(|(who, n, _)| (who, n)).collect(),
        };
        let t = digest_template(lang::of(s, d.id).await, &digest, &d.email_digest);
        let page = if digest.lines.is_empty() {
            ""
        } else {
            "activity"
        };
        let link = format!("{}/{page}", s.config.public_url.trim_end_matches('/'));
        let off = mailer::Unsubscribe::new(s, d.id);
        if let Err(e) = mailer::send_with(
            s,
            Some(d.id),
            &d.email,
            &d.display_name,
            &t,
            &link,
            Some(off),
        )
        .await
        {
            tracing::warn!(user = %d.id, "summary email not sent: {e}");
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct UnsubscribeQ {
    token: String,
}

/// Turns email summaries off with the signed link from one, signed in or not. A POST, because
/// mail scanners open every link in an email.
async fn unsubscribe(
    State(s): State<AppState>,
    Query(q): Query<UnsubscribeQ>,
) -> AppResult<Json<Value>> {
    let user = mailer::read_unsubscribe_token(&s.config.jwt_secret, &q.token).ok_or_else(|| {
        AppError::BadRequest(
            "That link isn't complete. Turn summaries off in Settings, Notifications instead."
                .into(),
        )
    })?;
    sqlx::query("UPDATE users SET email_digest = 'off' WHERE id = $1")
        .bind(user)
        .execute(&s.db)
        .await?;
    Ok(Json(json!({ "email_digest": "off" })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_cover_known_kinds_only() {
        assert!(filter_kinds("all").is_none());
        assert!(filter_kinds("unread").is_none());
        let all: Vec<&str> = ["mentions", "likes", "people"]
            .iter()
            .flat_map(|f| filter_kinds(f).unwrap().iter().copied())
            .collect();
        for k in &all {
            assert_ne!(
                digest_phrase(Lang::EN, k),
                digest_phrase(Lang::EN, "?"),
                "{k}"
            );
        }
        // No kind sits in two tabs.
        let mut sorted = all.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), all.len());
    }

    #[test]
    fn a_busy_post_buzzes_ever_more_rarely() {
        let likes = steps("like").unwrap();
        let mut last = 0;
        let mut buzzed = vec![];
        for count in 1..=60 {
            if again(likes, last, count) {
                last = count;
                buzzed.push(count);
            }
        }
        assert_eq!(buzzed, [1, 2, 3, 5, 10, 25, 50]);
        // After quiet hours, the next one catches up. After reading some, it starts over.
        assert!(again(likes, 3, 40));
        assert!(again(likes, 50, 1));
        assert!(!again(likes, 1000, BIGGEST_PILE));
        assert!(steps("mention").is_none());
    }

    #[test]
    fn alerts_open_what_they_are_about() {
        let (post, comment, who) = (Uuid::now_v7(), Uuid::now_v7(), Uuid::now_v7());
        let on = |kind, post, comment, others| {
            let a = Alert::new(kind, who, "ana", Target { post, comment }, others);
            (a.url, a.tag)
        };
        // Comments on one post share an alert; replies and other posts have their own.
        let (url, tag) = on("comment", Some(post), Some(comment), 2);
        assert_eq!(url, format!("/p/{post}?c={comment}"));
        assert_eq!(tag, format!("activity-comment-{post}"));
        let (_, tag) = on("reply", Some(post), Some(comment), 0);
        assert_eq!(tag, format!("activity-reply-{post}-{comment}"));
        assert_eq!(on("follow", None, None, 0).0, "/ana");
        assert_eq!(on("follow", None, None, 4).0, "/activity?f=people");
        assert_eq!(on("follow_request", None, None, 0).0, "/activity?f=people");
        assert_eq!(on("met", None, None, 0).1, format!("activity-met-{who}"));
    }

    #[test]
    fn digest_lists_a_few_and_counts_the_rest() {
        let mut d = Digest {
            lines: (0..6)
                .map(|i| (format!("user{i}"), "like".to_string()))
                .collect(),
            total: 9,
            ..Default::default()
        };
        let t = digest_template(Lang::EN, &d, "weekly");
        assert_eq!(t.subject, "You have 9 new notifications on Human");
        assert!(t.intro.contains("@user0 liked your post."));
        assert!(t.intro.contains("this week"));
        assert!(t.intro.ends_with("And 3 more."));
        d.lines.truncate(1);
        d.total = 1;
        let one = digest_template(Lang::EN, &d, "daily");
        assert_eq!(one.subject, "You have 1 new notification on Human");
        assert!(!one.intro.contains("more."));
        d.posts = vec![("ana".into(), 1)];
        d.posters = 1;
        let both = digest_template(Lang::EN, &d, "daily");
        assert!(both
            .intro
            .ends_with("@ana shared a new post since you were last here."));
        assert_eq!(both.button, "See your notifications");
    }

    #[test]
    fn digest_in_malay() {
        let d = Digest {
            lines: vec![("adam".into(), "like".into())],
            total: 3,
            posts: vec![("ana".into(), 1), ("ben".into(), 2)],
            posters: 2,
        };
        let t = digest_template(Lang::new("ms"), &d, "daily");
        assert_eq!(t.subject, "Anda ada 3 pemberitahuan baharu di Human");
        assert_eq!(
            t.intro,
            "Ini yang anda terlepas di Human hari ini: @adam menyukai hantaran anda. Dan 2 lagi. \
             @ana dan @ben berkongsi beberapa hantaran baharu sejak kali terakhir anda di sini."
        );
    }

    #[test]
    fn digest_of_only_posts_names_who_posted() {
        let posts = |names: &[&str], posters| {
            let d = Digest {
                posts: names.iter().map(|n| (n.to_string(), 2)).collect(),
                posters,
                ..Default::default()
            };
            digest_template(Lang::EN, &d, "weekly")
        };
        let t = posts(&["ana"], 1);
        assert_eq!(t.subject, "@ana posted on Human");
        assert_eq!(t.intro, "@ana shared new posts since you were last here.");
        assert_eq!(t.button, "See what's new");
        assert_eq!(
            posts(&["ana", "ben"], 2).subject,
            "@ana and @ben posted on Human"
        );
        assert_eq!(
            posts(&["ana", "ben", "cy"], 4).subject,
            "@ana, @ben, @cy and 1 other posted on Human"
        );
    }
}
