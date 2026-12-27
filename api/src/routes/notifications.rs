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
    guard, hub, mailer,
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
    if user == actor {
        return;
    }
    let id = Uuid::now_v7();
    // `push`: whether the person wants a device notification for this kind right now.
    let res: Result<Option<(bool, String, String)>, _> = sqlx::query_as(
        "WITH r AS (SELECT notify_push_off, notify_paused_until FROM users \
                    WHERE id = $2 AND status = 'active' AND NOT ($4 = ANY(notify_off))), \
              ins AS (INSERT INTO notifications (id, user_id, actor_id, kind, post_id, comment_id) \
                      SELECT $1,$2,$3,$4,$5,$6 FROM r WHERE NOT is_blocked($2, $3) \
                        AND ($5::uuid IS NULL OR EXISTS (SELECT 1 FROM posts p WHERE p.id = $5 AND can_see($2, p.author_id))) \
                      ON CONFLICT DO NOTHING RETURNING id) \
         SELECT NOT ($4 = ANY(r.notify_push_off)) AND (r.notify_paused_until IS NULL OR r.notify_paused_until < now()), \
                a.username::text, a.display_name \
         FROM ins, r, users a WHERE a.id = $3",
    )
    .bind(id)
    .bind(user)
    .bind(actor)
    .bind(kind)
    .bind(t.post)
    .bind(t.comment)
    .fetch_optional(&s.db)
    .await;
    match res {
        Ok(Some((push, username, display_name))) => {
            let push = push && !just_pushed(s, user, actor, kind, t).await;
            let event = json!({
                "type": "notification",
                "id": id,
                "kind": kind,
                "actor": { "username": username, "display_name": display_name },
                "post_id": t.post,
                "push": push,
            });
            hub::publish(s, &[user], &event).await;
            // Phone pushes follow the same per-kind choice and pause switch.
            if push {
                crate::push::activity(s, user, actor, kind, t);
            }
        }
        Ok(None) => {}
        Err(e) => tracing::warn!("notification not saved: {e}"),
    }
}

/// Whether the same person did the same thing within the last hour. Liking, unliking and liking
/// again puts the notification back in the list, but doesn't make the phone buzz twice.
async fn just_pushed(s: &AppState, user: Uuid, actor: Uuid, kind: &str, t: Target) -> bool {
    if !matches!(
        kind,
        "like" | "comment_like" | "follow" | "follow_request" | "repost"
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
                c.id AS comment_id, left(c.body, 120) AS comment_body, \
                t.id AS ticket_id, t.number AS ticket_number, t.subject AS ticket_subject, t.status AS ticket_status, \
                (SELECT f.status FROM follows f WHERE f.follower_id = $1 AND f.followee_id = n.actor_id) AS i_follow_actor, \
                {SUMMARY_COLUMNS} \
         FROM notifications n \
         JOIN users u ON u.id = n.actor_id AND u.status = 'active' \
         LEFT JOIN posts p ON p.id = n.post_id AND p.status = 'active' AND can_see($1, p.author_id) \
         LEFT JOIN comments c ON c.id = n.comment_id AND c.status = 'active' \
         LEFT JOIN support_tickets t ON t.id = n.ticket_id \
         WHERE n.user_id = $1 AND (n.created_at, n.id) < ($2, $3) \
           AND ($5::text[] IS NULL OR n.kind = ANY($5)) AND (NOT $6 OR n.read_at IS NULL) \
           AND (n.post_id IS NULL OR p.id IS NOT NULL) \
           AND (n.comment_id IS NULL OR c.id IS NOT NULL) \
         ORDER BY n.created_at DESC, n.id DESC LIMIT $4"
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
                json!({ "id": id, "kind": r.post_kind, "caption": r.post_caption, "thumb_url": r.post_thumb })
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

/// `count`: new since the list was last opened (the badge). `unread`: not yet read, in all
/// and per filter tab.
async fn unread(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let (count, unread, mentions, likes, people): (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE n.created_at > coalesce(u.notifications_seen_at, '-infinity')), \
                count(*), \
                count(*) FILTER (WHERE n.kind = ANY($2)), \
                count(*) FILTER (WHERE n.kind = ANY($3)), \
                count(*) FILTER (WHERE n.kind = ANY($4)) \
         FROM notifications n JOIN users u ON u.id = n.user_id \
         WHERE n.user_id = $1 AND n.read_at IS NULL \
           AND EXISTS (SELECT 1 FROM users a WHERE a.id = n.actor_id AND a.status = 'active') \
           AND (n.post_id IS NULL OR EXISTS (SELECT 1 FROM posts p WHERE p.id = n.post_id AND p.status = 'active' AND can_see($1, p.author_id))) \
           AND (n.comment_id IS NULL OR EXISTS (SELECT 1 FROM comments c WHERE c.id = n.comment_id AND c.status = 'active'))",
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
        read: true,
    });
    if b.ids.as_ref().is_some_and(|ids| ids.len() > 500) {
        return Err(AppError::BadRequest("Too many at once".into()));
    }
    sqlx::query(
        "UPDATE notifications SET read_at = CASE WHEN $3 THEN coalesce(read_at, now()) END \
         WHERE user_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2))",
    )
    .bind(user.id)
    .bind(&b.ids)
    .bind(b.read)
    .execute(&s.db)
    .await?;
    if b.ids.is_none() {
        sqlx::query("UPDATE users SET notifications_seen_at = now() WHERE id = $1")
            .bind(user.id)
            .execute(&s.db)
            .await?;
    }
    Ok(Json(json!({ "ok": true })))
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

/// One line of the email summary, after the person's name.
fn digest_phrase(kind: &str) -> &'static str {
    match kind {
        "like" => "liked your post",
        "comment" => "commented on your post",
        "reply" => "replied to your comment",
        "comment_like" => "liked your comment",
        "follow" => "started following you",
        "follow_request" => "asked to follow you",
        "follow_accept" => "accepted your follow request",
        "mention" => "mentioned you",
        "tag" => "tagged you in a post",
        "repost" => "reposted your post",
        "vouch" => "vouched that you're a real person",
        "credit" => "credited you on a post",
        "credit_accept" => "accepted your credit",
        "met" => "confirmed you met in person",
        "quote" => "quoted your post",
        _ => "did something on your posts",
    }
}

/// Builds the summary email from (actor, kind) lines, newest first, and the total.
pub fn digest_template(lines: &[(String, String)], total: i64, period: &str) -> mailer::Template {
    let shown: Vec<String> = lines
        .iter()
        .take(6)
        .map(|(who, kind)| format!("@{who} {}.", digest_phrase(kind)))
        .collect();
    let more = total - shown.len() as i64;
    let mut intro = format!(
        "Here's what you missed on Human{}: {}",
        if period == "daily" {
            " today"
        } else {
            " this week"
        },
        shown.join(" ")
    );
    if more > 0 {
        intro.push_str(&format!(" And {more} more."));
    }
    mailer::Template {
        kind: "notification_digest",
        subject: Cow::Owned(if total == 1 {
            "You have 1 new notification on Human".into()
        } else {
            format!("You have {total} new notifications on Human")
        }),
        intro: Cow::Owned(intro),
        button: Cow::Borrowed("See your notifications"),
        outro: Cow::Borrowed(
            "You get this because email summaries are on. Change how often, or turn them off, in Settings, Notifications.",
        ),
    }
}

/// Every 10 minutes, emails a summary to people whose daily or weekly summary is due and
/// who have unread notifications of the kinds they want by email. Claims each person with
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
    }
    let due: Vec<Due> = sqlx::query_as(
        "WITH due AS ( \
            SELECT u.id, greatest(coalesce(u.email_digest_sent_at, u.created_at), coalesce(u.notifications_seen_at, '-infinity')) AS since \
            FROM users u \
            WHERE u.email_digest <> 'off' AND u.status = 'active' AND u.email IS NOT NULL AND u.email_verified_at IS NOT NULL \
              AND coalesce(u.email_digest_sent_at, u.created_at) < now() - CASE u.email_digest WHEN 'daily' THEN interval '1 day' ELSE interval '7 days' END \
              AND (u.notify_paused_until IS NULL OR u.notify_paused_until < now()) \
              AND EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = u.id AND n.read_at IS NULL \
                          AND NOT (n.kind = ANY(u.notify_email_off)) AND n.ticket_id IS NULL \
                          AND n.created_at > greatest(coalesce(u.email_digest_sent_at, u.created_at), coalesce(u.notifications_seen_at, '-infinity'))) \
            ORDER BY u.email_digest_sent_at NULLS FIRST LIMIT 200 FOR UPDATE SKIP LOCKED) \
         UPDATE users u SET email_digest_sent_at = now() FROM due WHERE u.id = due.id \
         RETURNING u.id, u.email::text AS email, u.display_name, u.email_digest, due.since",
    )
    .fetch_all(&s.db)
    .await?;
    for d in due {
        let (total,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM notifications n JOIN users u ON u.id = n.user_id \
             WHERE n.user_id = $1 AND n.read_at IS NULL AND n.created_at > $2 AND NOT (n.kind = ANY(u.notify_email_off)) AND n.ticket_id IS NULL",
        )
        .bind(d.id)
        .bind(d.since)
        .fetch_one(&s.db)
        .await?;
        let lines: Vec<(String, String)> = sqlx::query_as(
            "SELECT a.username::text, n.kind FROM notifications n \
             JOIN users u ON u.id = n.user_id JOIN users a ON a.id = n.actor_id AND a.status = 'active' \
             WHERE n.user_id = $1 AND n.read_at IS NULL AND n.created_at > $2 AND NOT (n.kind = ANY(u.notify_email_off)) AND n.ticket_id IS NULL \
             ORDER BY n.created_at DESC LIMIT 6",
        )
        .bind(d.id)
        .bind(d.since)
        .fetch_all(&s.db)
        .await?;
        if lines.is_empty() {
            continue;
        }
        let t = digest_template(&lines, total, &d.email_digest);
        let link = format!("{}/activity", s.config.public_url.trim_end_matches('/'));
        if let Err(e) = mailer::send(s, Some(d.id), &d.email, &d.display_name, &t, &link).await {
            tracing::warn!(user = %d.id, "summary email not sent: {e}");
        }
    }
    Ok(())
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
            assert_ne!(digest_phrase(k), "did something on your posts", "{k}");
        }
        // No kind sits in two tabs.
        let mut sorted = all.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), all.len());
    }

    #[test]
    fn digest_lists_a_few_and_counts_the_rest() {
        let lines: Vec<(String, String)> = (0..6)
            .map(|i| (format!("user{i}"), "like".to_string()))
            .collect();
        let t = digest_template(&lines, 9, "weekly");
        assert_eq!(t.subject, "You have 9 new notifications on Human");
        assert!(t.intro.contains("@user0 liked your post."));
        assert!(t.intro.contains("this week"));
        assert!(t.intro.ends_with("And 3 more."));
        let one = digest_template(&lines[..1], 1, "daily");
        assert_eq!(one.subject, "You have 1 new notification on Human");
        assert!(!one.intro.contains("more."));
    }
}
