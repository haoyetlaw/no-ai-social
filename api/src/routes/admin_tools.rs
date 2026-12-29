//! More of the admin dashboard: an overview, a full view of one person,
//! a content browser, site settings and test-account cleanup.
#![allow(clippy::type_complexity)] // row tuples read straight from SQL
use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    accounts,
    auth::{AdminUser, ModUser},
    error::{AppError, AppResult},
    routes::{
        admin::{audit, left_out, not_about_self, sign_out},
        decisions, site,
    },
    state::AppState,
};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/admin/overview", get(overview))
        .route("/admin/users/{id}/detail", get(user_detail))
        .route("/admin/users/{id}/logout", post(force_logout))
        .route("/admin/users/{id}/delete", post(delete_user))
        .route("/admin/posts", get(posts))
        .route("/admin/posts/{id}/restore", post(restore_post))
        .route("/admin/site", get(site_get).patch(site_set))
        .route("/admin/cleanup", get(cleanup_preview).post(cleanup))
        .route("/admin/auto-follow/apply", post(auto_follow_apply))
}

const TEST_ACCOUNTS: &str = "email::text LIKE '%@test.com' AND role = 'user'";

fn like(q: &str) -> String {
    format!(
        "%{}%",
        q.trim()
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_")
    )
}

/// The shape of the site: what people post, how they sign in, who's most loved.
async fn overview(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let by_kind: Vec<(String, i64)> = sqlx::query_as(
        "SELECT kind, count(*) FROM posts WHERE status = 'active' GROUP BY kind ORDER BY count(*) DESC",
    )
    .fetch_all(&s.db)
    .await?;
    let sign_in: (i64, i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE password_hash IS NOT NULL AND email IS NOT NULL), \
                count(*) FILTER (WHERE google_sub IS NOT NULL), \
                count(*) FILTER (WHERE phone IS NOT NULL) FROM users",
    )
    .fetch_one(&s.db)
    .await?;
    let engagement: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM likes WHERE created_at > now() - interval '1 day'), \
                (SELECT count(*) FROM comments WHERE created_at > now() - interval '1 day'), \
                (SELECT count(*) FROM follows WHERE created_at > now() - interval '1 day'), \
                (SELECT count(*) FROM users WHERE is_private)",
    )
    .fetch_one(&s.db)
    .await?;
    let top: Vec<(String, String, Option<String>, i64, i64)> = sqlx::query_as(
        "SELECT u.username::text, u.display_name, u.avatar_url, count(p.id), COALESCE(sum(p.like_count), 0)::bigint \
         FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE p.status = 'active' AND p.created_at > now() - interval '30 days' \
         GROUP BY u.id ORDER BY 5 DESC, 4 DESC LIMIT 8",
    )
    .fetch_all(&s.db)
    .await?;
    let test_accounts: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT count(*) FROM users WHERE {TEST_ACCOUNTS}"
    )))
    .fetch_one(&s.db)
    .await?;
    let reasons: Vec<(String, i64)> = sqlx::query_as(
        "SELECT reason, count(*) FROM reports WHERE created_at > now() - interval '30 days' GROUP BY reason ORDER BY 2 DESC",
    )
    .fetch_all(&s.db)
    .await?;
    let tags: Vec<(String, i64)> = sqlx::query_as(
        "SELECT h.tag::text, count(*) FROM post_hashtags h JOIN posts p ON p.id = h.post_id \
         WHERE p.status = 'active' AND p.created_at > now() - interval '30 days' GROUP BY h.tag ORDER BY 2 DESC LIMIT 10",
    )
    .fetch_all(&s.db)
    .await?;
    let series = |sql: &'static str| sqlx::query_as::<_, (String, i64)>(sql).fetch_all(&s.db);
    let messages_by_day = series(
        // One pass over the last two weeks (uses the created_at index), not one count per day.
        "SELECT to_char(d, 'YYYY-MM-DD'), COALESCE(c.n, 0) \
         FROM generate_series(current_date - 13, current_date, interval '1 day') d \
         LEFT JOIN (SELECT created_at::date AS day, count(*) AS n FROM messages \
                    WHERE created_at >= current_date - 13 GROUP BY 1) c ON c.day = d::date \
         ORDER BY d",
    )
    .await?;
    let active_by_day = series(
        "SELECT to_char(d, 'YYYY-MM-DD'), (SELECT count(DISTINCT user_id) FROM sessions WHERE last_seen::date >= d::date AND created_at::date <= d::date) \
         FROM generate_series(current_date - 13, current_date, interval '1 day') d ORDER BY d",
    )
    .await?;
    let media: Vec<(String, i64)> = sqlx::query_as(
        "SELECT media_type, count(*) FROM media GROUP BY media_type ORDER BY 2 DESC",
    )
    .fetch_all(&s.db)
    .await?;
    let chats: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM conversations WHERE NOT is_group), (SELECT count(*) FROM conversations WHERE is_group), \
                (SELECT count(*) FROM stickers), (SELECT count(*) FROM stories WHERE created_at > now() - interval '1 day')",
    )
    .fetch_one(&s.db)
    .await?;
    let db_size: String =
        sqlx::query_scalar("SELECT pg_size_pretty(pg_database_size(current_database()))")
            .fetch_one(&s.db)
            .await?;
    let recent: Vec<(Uuid, String, String, Option<String>, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, username::text, display_name, avatar_url, created_at FROM users ORDER BY created_at DESC LIMIT 8",
    )
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({
        "reports_by_reason": reasons.into_iter().map(|(k, n)| json!({ "reason": k, "count": n })).collect::<Vec<_>>(),
        "top_tags": tags.into_iter().map(|(k, n)| json!({ "tag": k, "count": n })).collect::<Vec<_>>(),
        "messages_by_day": messages_by_day.into_iter().map(|(d, n)| json!({ "day": d, "count": n })).collect::<Vec<_>>(),
        "active_by_day": active_by_day.into_iter().map(|(d, n)| json!({ "day": d, "count": n })).collect::<Vec<_>>(),
        "media_by_type": media.into_iter().map(|(k, n)| json!({ "type": k, "count": n })).collect::<Vec<_>>(),
        "direct_chats": chats.0, "group_chats": chats.1, "stickers": chats.2, "stories_24h": chats.3,
        "database_size": db_size,
        "recent_signups": recent.into_iter().map(|(id, u, d, a, at)| json!({
            "id": id, "username": u, "display_name": d, "avatar_url": a, "created_at": at
        })).collect::<Vec<_>>(),
        "posts_by_kind": by_kind.into_iter().map(|(k, n)| json!({ "kind": k, "count": n })).collect::<Vec<_>>(),
        "sign_in": { "email": sign_in.0, "google": sign_in.1, "phone": sign_in.2 },
        "likes_24h": engagement.0, "comments_24h": engagement.1, "follows_24h": engagement.2,
        "private_accounts": engagement.3,
        "top_creators": top.into_iter().map(|(u, d, a, posts, likes)| json!({
            "username": u, "display_name": d, "avatar_url": a, "posts": posts, "likes": likes
        })).collect::<Vec<_>>(),
        "test_accounts": test_accounts,
    })))
}

#[derive(Serialize, sqlx::FromRow)]
struct AdminPost {
    id: Uuid,
    author_id: Uuid,
    kind: String,
    title: String,
    caption: String,
    status: String,
    created_at: DateTime<Utc>,
    like_count: i32,
    comment_count: i32,
    author: String,
    thumb: Option<String>,
    open_reports: i64,
}

/// SQL condition: a post `p` by `u` the team may read here. Nobody sees a draft, not even a deleted
/// one. What an account kept private, or its author deleted, only shows once someone reported it.
const FOR_THE_TEAM: &str = "p.status <> 'draft' AND p.removed_from IS DISTINCT FROM 'draft' AND ( \
     (p.status = 'active' AND NOT u.is_private) OR (p.status = 'removed' AND p.removed_by IS DISTINCT FROM p.author_id) \
     OR EXISTS (SELECT 1 FROM reports r WHERE r.target_type = 'post' AND r.target_id = p.id))";

const POST_COLUMNS: &str = "p.id, p.author_id, p.kind, p.title, left(p.caption, 240) AS caption, p.status, p.created_at, p.like_count, p.comment_count, \
     u.username::text AS author, \
     (SELECT COALESCE(m.thumb_url, m.url) FROM post_media pm JOIN media m ON m.id = pm.media_id WHERE pm.post_id = p.id ORDER BY pm.position LIMIT 1) AS thumb, \
     (SELECT count(*) FROM reports r WHERE r.target_type = 'post' AND r.target_id = p.id AND r.status = 'open') AS open_reports";

/// Everything about one person, for deciding what to do about them.
async fn user_detail(
    State(s): State<AppState>,
    _a: AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let u: Option<(String, String, String, Option<String>, Option<String>, Option<String>, String, String, bool, bool, bool, DateTime<Utc>)> =
        sqlx::query_as(
            "SELECT username::text, display_name, bio, avatar_url, email::text, phone, role, status, is_private, \
               password_hash IS NOT NULL, google_sub IS NOT NULL, created_at FROM users WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&s.db)
        .await?;
    let Some(u) = u else {
        return Err(AppError::NotFound("That account is gone".into()));
    };
    let (birth_date, country): (Option<chrono::NaiveDate>, Option<String>) =
        sqlx::query_as("SELECT birth_date, country FROM users WHERE id = $1")
            .bind(id)
            .fetch_one(&s.db)
            .await?;
    let email_verified: bool =
        sqlx::query_scalar("SELECT email_verified_at IS NOT NULL FROM users WHERE id = $1")
            .bind(id)
            .fetch_one(&s.db)
            .await?;
    let emails: Vec<(String, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT kind, status, created_at FROM email_outbox WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    let counts: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM posts WHERE author_id = $1 AND status = 'active'), \
                (SELECT count(*) FROM comments WHERE author_id = $1 AND status = 'active'), \
                (SELECT count(*) FROM follows WHERE followee_id = $1 AND status = 'accepted'), \
                (SELECT count(*) FROM follows WHERE follower_id = $1 AND status = 'accepted'), \
                (SELECT count(DISTINCT target_id) FROM reports WHERE status = 'open' AND owner_id = $1)",
    )
    .bind(id)
    .fetch_one(&s.db)
    .await?;
    let sessions: Vec<(Uuid, String, String, DateTime<Utc>, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, user_agent, ip, created_at, last_seen FROM sessions WHERE user_id = $1 AND revoked_at IS NULL \
         ORDER BY last_seen DESC LIMIT 10",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    let posts = sqlx::query_as::<_, AdminPost>(sqlx::AssertSqlSafe(format!(
        "SELECT {POST_COLUMNS} FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE p.author_id = $1 AND {FOR_THE_TEAM} ORDER BY p.created_at DESC LIMIT 12"
    )))
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    let history: Vec<(String, String, DateTime<Utc>, Option<String>)> = sqlx::query_as(
        "SELECT a.action, a.note, a.created_at, u.username::text FROM admin_actions a LEFT JOIN users u ON u.id = a.admin_id \
         WHERE a.target_id = $1 ORDER BY a.created_at DESC LIMIT 20",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    let decisions: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', id, 'kind', kind, 'target_type', target_type, 'reason', reason, 'message', message, \
           'until', until, 'created_at', created_at, 'reversed_at', reversed_at, 'appealed_at', appealed_at, 'outcome', outcome) \
         FROM decisions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?;
    let (suspended_until, vouched): (Option<DateTime<Utc>>, bool) = sqlx::query_as(
        "SELECT CASE WHEN suspended_until > now() THEN suspended_until END, vouched_at IS NOT NULL FROM users WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&s.db)
    .await?;
    Ok(Json(json!({
        "decisions": decisions, "suspended_until": suspended_until, "vouched": vouched,
        "id": id, "username": u.0, "display_name": u.1, "bio": u.2, "avatar_url": u.3,
        "email": u.4, "phone": u.5, "role": u.6, "status": u.7, "is_private": u.8,
        "has_password": u.9, "google_linked": u.10, "created_at": u.11,
        "posts": counts.0, "comments": counts.1, "followers": counts.2, "following": counts.3,
        "open_reports": counts.4,
        "email_verified": email_verified,
        "birth_date": birth_date,
        "country": country,
        "emails": emails.into_iter().map(|(k, st, at)| json!({ "kind": k, "status": st, "created_at": at })).collect::<Vec<_>>(),
        "sessions": sessions.into_iter().map(|(sid, ua, ip, c, l)| json!({
            "id": sid, "user_agent": ua, "ip": ip, "created_at": c, "last_seen": l
        })).collect::<Vec<_>>(),
        "recent_posts": posts,
        "history": history.into_iter().map(|(a, n, at, by)| json!({
            "action": a, "note": n, "created_at": at, "admin": by
        })).collect::<Vec<_>>(),
    })))
}

#[derive(Deserialize, Default)]
struct Note {
    #[serde(default)]
    note: String,
}

/// Signs someone out everywhere, for example after their account was taken over.
async fn force_logout(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    body: Option<Json<Note>>,
) -> AppResult<Json<Value>> {
    let note = body.map(|b| b.0.note).unwrap_or_default();
    let n = sign_out(&s, admin.id, id, &note).await?;
    Ok(Json(json!({ "ended": n })))
}

/// Deletes an account and everything in it. Admin accounts must be demoted first.
async fn delete_user(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    body: Option<Json<Note>>,
) -> AppResult<Json<Value>> {
    if id == admin.id {
        return Err(AppError::BadRequest(
            "You can't delete your own account here".into(),
        ));
    }
    let row: Option<(String, String)> =
        sqlx::query_as("SELECT username::text, role FROM users WHERE id = $1")
            .bind(id)
            .fetch_optional(&s.db)
            .await?;
    let Some((username, role)) = row else {
        return Err(AppError::NotFound("That account is gone".into()));
    };
    if role != "user" {
        return Err(AppError::BadRequest("Take them off the team first".into()));
    }
    accounts::delete(&s, &[id]).await?;
    let note = body.map(|b| b.0.note).unwrap_or_default();
    audit(
        &s,
        admin.id,
        "delete_user",
        "user",
        id,
        format!("@{username} {note}").trim(),
    )
    .await?;
    Ok(Json(json!({ "deleted": true })))
}

#[derive(Deserialize)]
struct PostQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    reported: bool,
    #[serde(default)]
    offset: i64,
}

/// Every post on the site, searchable by words, author, kind and status.
async fn posts(
    State(s): State<AppState>,
    ModUser(actor): ModUser,
    Query(q): Query<PostQuery>,
) -> AppResult<Json<Vec<AdminPost>>> {
    let mut rows = sqlx::query_as::<_, AdminPost>(sqlx::AssertSqlSafe(format!(
        "SELECT {POST_COLUMNS} FROM posts p JOIN users u ON u.id = p.author_id \
         WHERE {FOR_THE_TEAM} \
           AND ($1 = '%%' OR p.caption ILIKE $1 OR p.title ILIKE $1 OR u.username::text ILIKE $1) \
           AND ($2 = '' OR p.kind = $2) AND ($3 = '' OR p.status = $3) \
           AND (NOT $4 OR p.author_id IS DISTINCT FROM $6 AND EXISTS (SELECT 1 FROM reports r WHERE r.target_type = 'post' AND r.target_id = p.id AND r.status = 'open')) \
         ORDER BY p.created_at DESC LIMIT 40 OFFSET $5"
    )))
    .bind(like(&q.q))
    .bind(&q.kind)
    .bind(&q.status)
    .bind(q.reported)
    .bind(q.offset.max(0))
    .bind(left_out(&actor))
    .fetch_all(&s.db)
    .await?;
    // Moderators aren't told that something of theirs was reported.
    if let Some(own) = left_out(&actor) {
        for p in rows.iter_mut().filter(|p| p.author_id == own) {
            p.open_reports = 0;
        }
    }
    Ok(Json(rows))
}

async fn restore_post(
    State(s): State<AppState>,
    ModUser(admin): ModUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let gone = || AppError::NotFound("That post isn't removed".into());
    let (author, by_author): (Uuid, bool) = sqlx::query_as(
        "SELECT author_id, removed_by IS NOT DISTINCT FROM author_id FROM posts WHERE id = $1 AND status = 'removed'",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(gone)?;
    // It could even be a draft nobody has ever seen.
    if by_author {
        return Err(AppError::Forbidden(
            "Its author deleted this post, so it stays deleted".into(),
        ));
    }
    not_about_self(&admin, Some(author))?;
    let n = sqlx::query(
        "UPDATE posts SET status = 'active', removed_from = NULL, removed_by = NULL, removed_at = NULL \
         WHERE id = $1 AND status = 'removed' AND removed_by IS DISTINCT FROM author_id",
    )
    .bind(id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(gone());
    }
    decisions::put_back(&s, "post", id, admin.id).await?;
    audit(&s, admin.id, "restore_post", "post", id, "").await?;
    Ok(Json(json!({ "ok": true })))
}

async fn site_get(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    Ok(Json(site::get_all(&s).await?))
}

#[derive(Deserialize)]
struct SiteBody {
    announcement: Option<String>,
    signups_open: Option<bool>,
    auto_follow: Option<String>,
}

async fn site_set(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Json(b): Json<SiteBody>,
) -> AppResult<Json<Value>> {
    let mut set = Vec::new();
    if let Some(a) = b.announcement {
        let a = a.trim().to_string();
        if a.chars().count() > 280 {
            return Err(AppError::BadRequest(
                "Keep the announcement under 280 characters".into(),
            ));
        }
        set.push(("announcement", a));
    }
    if let Some(o) = b.signups_open {
        set.push(("signups_open", o.to_string()));
    }
    if let Some(u) = b.auto_follow {
        let u = u.trim().trim_start_matches('@').to_lowercase();
        if !u.is_empty() {
            let exists: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM users WHERE username = $1)")
                    .bind(&u)
                    .fetch_one(&s.db)
                    .await?;
            if !exists {
                return Err(AppError::BadRequest(format!(
                    "There's no account called @{u}"
                )));
            }
        }
        set.push(("auto_follow", u));
    }
    for (k, v) in set {
        debug_assert!(site::KEYS.contains(&k));
        sqlx::query(
            "INSERT INTO site_settings (key, value, updated_at) VALUES ($1, $2, now()) \
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
        )
        .bind(k)
        .bind(&v)
        .execute(&s.db)
        .await?;
        audit(&s, admin.id, &format!("site_{k}"), "site", Uuid::nil(), &v).await?;
    }
    Ok(Json(site::get_all(&s).await?))
}

async fn cleanup_preview(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let names: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT username::text FROM users WHERE {TEST_ACCOUNTS} ORDER BY created_at DESC"
    )))
    .fetch_all(&s.db)
    .await?;
    Ok(Json(
        json!({ "count": names.len(), "sample": names.into_iter().take(12).collect::<Vec<_>>() }),
    ))
}

/// Deletes the accounts the automated tests made (emails ending in @test.com),
/// and everything they posted. Admin accounts are kept.
async fn cleanup(State(s): State<AppState>, AdminUser(admin): AdminUser) -> AppResult<Json<Value>> {
    let ids: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT id FROM users WHERE {TEST_ACCOUNTS} AND id <> $1"
    )))
    .bind(admin.id)
    .fetch_all(&s.db)
    .await?;
    let n = accounts::delete(&s, &ids).await?;
    audit(
        &s,
        admin.id,
        "cleanup_test_accounts",
        "site",
        Uuid::nil(),
        &format!("{n} accounts"),
    )
    .await?;
    Ok(Json(json!({ "deleted": n })))
}

/// Makes every existing account follow the auto-follow account now.
async fn auto_follow_apply(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
) -> AppResult<Json<Value>> {
    let n = site::auto_follow_all(&s).await?;
    audit(
        &s,
        admin.id,
        "auto_follow_all",
        "site",
        Uuid::nil(),
        &format!("{n} follows"),
    )
    .await?;
    Ok(Json(json!({ "added": n })))
}
