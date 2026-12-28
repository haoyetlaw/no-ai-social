//! What makes Human different: members vouch that each other are real people,
//! and flag posts that look AI-made so the community and moderators can check them.

use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AdminUser, AuthUser, MaybeUser, ModUser},
    content::{self, PostView},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    routes::{
        admin::{left_out, not_about_self},
        decisions, notifications,
    },
    state::AppState,
};

/// Vouches from vouched members needed for the badge.
pub const VOUCHES_NEEDED: i64 = 3;
/// Counted flags needed before a post is marked disputed.
pub const FLAGS_TO_DISPUTE: i64 = 3;
/// Popular posts are seen by more people who might gang up, so they need more flags: one more
/// for every so many likes, up to a limit.
const LIKES_PER_EXTRA_FLAG: i64 = 100;
const MAX_FLAGS_TO_DISPUTE: i64 = 10;
/// How old an account must be for its flags to count, unless it's vouched for.
const FLAG_AGE_DAYS: i32 = 14;
const MAX_NOTE: usize = 140;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/users/{username}/vouch", post(vouch).delete(unvouch))
        .route("/users/{username}/vouches", get(vouches_for))
        .route("/posts/{id}/ai-flag", post(flag).delete(unflag))
        .route("/posts/{id}/ai-response", post(respond))
        .route("/admin/ai-disputes", get(disputes))
        .route("/admin/posts/{id}/ai-verdict", post(verdict))
        .route(
            "/admin/users/{id}/vouched",
            post(admin_vouch).delete(admin_unvouch),
        )
}

async fn user_id(s: &AppState, username: &str) -> AppResult<Uuid> {
    sqlx::query_scalar("SELECT id FROM users WHERE username = $1 AND status = 'active'")
        .bind(username.trim())
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))
}

/// Grants or removes a community badge to match the vouches someone has now.
/// A badge an admin granted is left alone.
pub async fn refresh_badge(s: &AppState, user: Uuid) -> AppResult<bool> {
    let counted: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM vouches v JOIN users x ON x.id = v.voucher_id \
         WHERE v.vouchee_id = $1 AND x.status = 'active' AND (x.vouched_at IS NOT NULL OR x.role = 'admin')",
    )
    .bind(user)
    .fetch_one(&s.db)
    .await?;
    let vouched: bool = sqlx::query_scalar(
        "UPDATE users SET \
           vouched_at = CASE WHEN vouch_source = 'admin' THEN vouched_at \
                             WHEN $2 THEN COALESCE(vouched_at, now()) ELSE NULL END, \
           vouch_source = CASE WHEN vouch_source = 'admin' THEN 'admin' \
                               WHEN $2 THEN 'community' ELSE NULL END \
         WHERE id = $1 RETURNING vouched_at IS NOT NULL",
    )
    .bind(user)
    .bind(counted >= VOUCHES_NEEDED)
    .fetch_one(&s.db)
    .await?;
    Ok(vouched)
}

/// Someone's vouches count, or stop counting: brings the badges of the people they vouched for up
/// to date, and so on for whoever those vouched for. Without this, a banned person's friends keep
/// the badge that person got them.
pub async fn refresh_vouchees(s: &AppState, user: Uuid) -> AppResult<()> {
    let mut waiting = vec![user];
    while let Some(voucher) = waiting.pop() {
        let theirs: Vec<(Uuid, bool)> = sqlx::query_as(
            "SELECT u.id, u.vouched_at IS NOT NULL FROM vouches v JOIN users u ON u.id = v.vouchee_id \
             WHERE v.voucher_id = $1",
        )
        .bind(voucher)
        .fetch_all(&s.db)
        .await?;
        for (id, before) in theirs {
            // Only a badge that changed can change others.
            if refresh_badge(s, id).await? != before {
                waiting.push(id);
            }
        }
    }
    Ok(())
}

#[derive(Deserialize, Default)]
struct VouchBody {
    #[serde(default)]
    note: String,
}

/// Vouch that someone is a real person you know. Only vouched members (and admins) can vouch,
/// and only for someone they follow or who follows them.
async fn vouch(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
    body: Option<Json<VouchBody>>,
) -> AppResult<Json<Value>> {
    let note = body
        .map(|b| b.0.note)
        .unwrap_or_default()
        .trim()
        .to_string();
    if note.chars().count() > MAX_NOTE {
        return Err(AppError::BadRequest(format!(
            "Keep the note under {MAX_NOTE} characters"
        )));
    }
    let target = user_id(&s, &username).await?;
    if target == user.id {
        return Err(AppError::BadRequest("You can't vouch for yourself".into()));
    }
    let (can, knows, blocked): (bool, bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM users WHERE id = $1 AND (vouched_at IS NOT NULL OR role = 'admin')), \
                EXISTS (SELECT 1 FROM follows WHERE status = 'accepted' AND \
                        ((follower_id = $1 AND followee_id = $2) OR (follower_id = $2 AND followee_id = $1))), \
                is_blocked($1, $2)",
    )
    .bind(user.id)
    .bind(target)
    .fetch_one(&s.db)
    .await?;
    if blocked {
        return Err(AppError::NotFound("That account doesn't exist".into()));
    }
    if !can {
        return Err(AppError::Forbidden(format!(
            "Only vouched humans can vouch. Ask {VOUCHES_NEEDED} people who know you to vouch for you first."
        )));
    }
    if !knows {
        return Err(AppError::BadRequest(
            "Only vouch for people you know: one of you has to follow the other".into(),
        ));
    }
    ratelimit::check(&s, &format!("vouch:{}", user.id), 10, 7 * 24 * 3600).await?;
    sqlx::query(
        "INSERT INTO vouches (voucher_id, vouchee_id, note) VALUES ($1, $2, $3) \
         ON CONFLICT (voucher_id, vouchee_id) DO UPDATE SET note = EXCLUDED.note",
    )
    .bind(user.id)
    .bind(target)
    .bind(&note)
    .execute(&s.db)
    .await?;
    let vouched = refresh_badge(&s, target).await?;
    notifications::notify(
        &s,
        target,
        user.id,
        "vouch",
        notifications::Target::default(),
    )
    .await;
    Ok(Json(json!({ "vouched_by_me": true, "vouched": vouched })))
}

async fn unvouch(
    State(s): State<AppState>,
    user: AuthUser,
    Path(username): Path<String>,
) -> AppResult<Json<Value>> {
    let target = user_id(&s, &username).await?;
    sqlx::query("DELETE FROM vouches WHERE voucher_id = $1 AND vouchee_id = $2")
        .bind(user.id)
        .bind(target)
        .execute(&s.db)
        .await?;
    let vouched = refresh_badge(&s, target).await?;
    if !vouched {
        refresh_vouchees(&s, target).await?;
    }
    Ok(Json(json!({ "vouched_by_me": false, "vouched": vouched })))
}

#[derive(Serialize, sqlx::FromRow)]
struct Voucher {
    #[sqlx(flatten)]
    #[serde(flatten)]
    user: UserSummary,
    note: String,
    vouched_on: DateTime<Utc>,
}

/// Who vouches for someone, with their short notes.
async fn vouches_for(
    State(s): State<AppState>,
    MaybeUser(viewer): MaybeUser,
    Path(username): Path<String>,
) -> AppResult<Json<Vec<Voucher>>> {
    let viewer = viewer.map(|v| v.id);
    let target = user_id(&s, &username).await?;
    let blocked: bool = sqlx::query_scalar("SELECT $1::uuid IS NOT NULL AND is_blocked($1, $2)")
        .bind(viewer)
        .bind(target)
        .fetch_one(&s.db)
        .await?;
    if blocked {
        return Err(AppError::NotFound("That account doesn't exist".into()));
    }
    let list = sqlx::query_as::<_, Voucher>(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS}, v.note, v.created_at AS vouched_on FROM vouches v JOIN users u ON u.id = v.voucher_id \
         WHERE v.vouchee_id = $1 AND u.status = 'active' AND ($2::uuid IS NULL OR NOT is_blocked(u.id, $2)) \
         ORDER BY v.created_at DESC LIMIT 100"
    )))
    .bind(target)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(list))
}

#[derive(Deserialize)]
struct FlagBody {
    reason: String,
}

/// Whether someone's flags count towards marking a post disputed. Three accounts made this
/// morning mustn't be able to put a label on someone's work, so a flagger is either vouched for
/// by other members (or an admin), or has had an account with a confirmed address or number for
/// two weeks. Someone moderators keep overruling stops counting. Every flag is still shown to
/// moderators.
async fn flags_count(s: &AppState, user: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT (u.vouched_at IS NOT NULL OR u.role = 'admin' OR (u.created_at < now() - make_interval(days => $2) \
                 AND (u.email_verified_at IS NOT NULL OR u.google_sub IS NOT NULL OR u.phone IS NOT NULL))) \
           AND r.overruled < greatest(3, 2 * r.upheld) \
         FROM users u, LATERAL ( \
           SELECT count(*) FILTER (WHERE p.ai_status = 'cleared') AS overruled, \
                  count(*) FILTER (WHERE p.ai_status = 'disputed' AND p.status = 'removed') AS upheld \
           FROM ai_flags f JOIN posts p ON p.id = f.post_id \
           WHERE f.user_id = u.id AND f.created_at > now() - interval '180 days') r \
         WHERE u.id = $1",
    )
    .bind(user)
    .bind(FLAG_AGE_DAYS)
    .fetch_one(&s.db)
    .await?)
}

/// Marks posts disputed, or lifts it, to match the flags they have now. A dispute isn't lifted
/// just because the post got more likes. Posts a moderator cleared are left alone. The author hears
/// when their post is marked, so they can explain how they made it.
pub async fn refresh_disputes(s: &AppState, posts: &[Uuid]) -> AppResult<()> {
    if posts.is_empty() {
        return Ok(());
    }
    let changed: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "UPDATE posts p SET ai_status = n.next FROM ( \
           SELECT q.id, CASE WHEN c.n >= least($4, $2 + q.like_count / $3) THEN 'disputed' \
                             WHEN c.n < $2 THEN 'none' ELSE q.ai_status END AS next \
           FROM posts q, LATERAL (SELECT count(*) AS n FROM ai_flags WHERE post_id = q.id AND counted) c \
           WHERE q.id = ANY($1)) n \
         WHERE p.id = n.id AND p.status <> 'removed' AND p.ai_status IN ('none', 'disputed') AND p.ai_status <> n.next \
         RETURNING p.id, p.author_id, p.ai_status",
    )
    .bind(posts)
    .bind(FLAGS_TO_DISPUTE)
    .bind(LIKES_PER_EXTRA_FLAG)
    .bind(MAX_FLAGS_TO_DISPUTE)
    .fetch_all(&s.db)
    .await?;
    for (post, author, status) in changed {
        if status == "disputed" {
            notifications::notify_own(s, author, "ai_disputed", post).await;
        } else {
            notifications::retract_own(s, author, "ai_disputed", post).await;
        }
    }
    Ok(())
}

/// A banned person's flags stop counting.
pub async fn discount_flags(s: &AppState, user: Uuid) -> AppResult<()> {
    let posts: Vec<Uuid> = sqlx::query_scalar(
        "UPDATE ai_flags SET counted = false WHERE user_id = $1 AND counted RETURNING post_id",
    )
    .bind(user)
    .fetch_all(&s.db)
    .await?;
    refresh_disputes(s, &posts).await
}

fn checked_already() -> AppError {
    AppError::BadRequest("A moderator already checked this post and found no sign of AI".into())
}

/// Flag a post as looking AI-made. Enough counted flags mark it disputed for everyone.
async fn flag(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<FlagBody>,
) -> AppResult<Json<PostView>> {
    if !["image", "video", "text", "deepfake", "other"].contains(&b.reason.as_str()) {
        return Err(AppError::BadRequest("Pick a reason".into()));
    }
    let p = content::one(&s, Some(user.id), id).await?;
    if p.author.id == user.id {
        return Err(AppError::BadRequest("You can't flag your own post".into()));
    }
    if p.ai_status == "cleared" {
        return Err(checked_already());
    }
    ratelimit::check(&s, &format!("aiflag:{}", user.id), 30, 24 * 3600).await?;
    let counted = flags_count(&s, user.id).await?;
    sqlx::query(
        "INSERT INTO ai_flags (post_id, user_id, reason, counted) VALUES ($1, $2, $3, $4) \
         ON CONFLICT (post_id, user_id) DO UPDATE SET reason = EXCLUDED.reason, counted = EXCLUDED.counted",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.reason)
    .bind(counted)
    .execute(&s.db)
    .await?;
    refresh_disputes(&s, &[id]).await?;
    Ok(Json(content::one(&s, Some(user.id), id).await?))
}

async fn unflag(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<PostView>> {
    // Once a moderator has decided, flags stay as part of the flagger's record.
    if content::one(&s, Some(user.id), id).await?.ai_status == "cleared" {
        return Err(checked_already());
    }
    sqlx::query("DELETE FROM ai_flags WHERE post_id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    refresh_disputes(&s, &[id]).await?;
    Ok(Json(content::one(&s, Some(user.id), id).await?))
}

#[derive(Deserialize)]
struct ResponseBody {
    note: String,
}

/// The creator answers a dispute: how they made it, what tools they used.
async fn respond(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<ResponseBody>,
) -> AppResult<Json<PostView>> {
    let note = b.note.trim();
    if note.is_empty() || note.chars().count() > 600 {
        return Err(AppError::BadRequest(
            "Write 1 to 600 characters about how you made it".into(),
        ));
    }
    let n = sqlx::query(
        "UPDATE posts SET ai_response = $3 WHERE id = $1 AND author_id = $2 AND status = 'active'",
    )
    .bind(id)
    .bind(user.id)
    .bind(note)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound(
            "That post isn't yours or is gone".into(),
        ));
    }
    Ok(Json(content::one(&s, Some(user.id), id).await?))
}

#[derive(Serialize)]
struct Dispute {
    post: PostView,
    reasons: Value,
}

/// Posts waiting for a moderator, oldest first: disputed ones, then ones that several people
/// flagged but whose flags don't count enough to mark them.
async fn disputes(
    State(s): State<AppState>,
    ModUser(admin): ModUser,
) -> AppResult<Json<Vec<Dispute>>> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT p.id FROM posts p WHERE p.status = 'active' AND ($2::uuid IS NULL OR p.author_id <> $2) \
           AND (p.ai_status = 'disputed' OR (p.ai_status = 'none' AND p.id IN (SELECT post_id FROM ai_flags GROUP BY post_id HAVING count(*) >= $1))) \
         ORDER BY p.ai_status = 'disputed' DESC, p.created_at LIMIT 100",
    )
    .bind(FLAGS_TO_DISPUTE)
    .bind(left_out(&admin))
    .fetch_all(&s.db)
    .await?;
    let posts = content::hydrate(&s, Some(admin.id), &ids).await?;
    let mut out = Vec::with_capacity(posts.len());
    for p in posts {
        let reasons: Value = sqlx::query_scalar(
            "SELECT COALESCE(jsonb_object_agg(reason, n), '{}'::jsonb) FROM \
             (SELECT reason, count(*) AS n FROM ai_flags WHERE post_id = $1 GROUP BY reason) r",
        )
        .bind(p.id)
        .fetch_one(&s.db)
        .await?;
        out.push(Dispute { post: p, reasons });
    }
    Ok(Json(out))
}

#[derive(Deserialize)]
struct VerdictBody {
    /// "human": the post stays, marked as checked, with no sign of AI found. "ai": it's removed.
    verdict: String,
    #[serde(default)]
    note: String,
}

async fn verdict(
    State(s): State<AppState>,
    ModUser(admin): ModUser,
    Path(id): Path<Uuid>,
    Json(b): Json<VerdictBody>,
) -> AppResult<Json<Value>> {
    let author: Option<Uuid> = sqlx::query_scalar("SELECT author_id FROM posts WHERE id = $1")
        .bind(id)
        .fetch_optional(&s.db)
        .await?;
    not_about_self(&admin, author)?;
    let sql = match b.verdict.as_str() {
        "human" => "UPDATE posts SET ai_status = 'cleared' WHERE id = $1 AND status = 'active' RETURNING author_id",
        // Marked too, so it counts for the record of the people who flagged it.
        "ai" => "UPDATE posts SET status = 'removed', ai_status = 'disputed', updated_at = now() WHERE id = $1 AND status = 'active' RETURNING author_id",
        _ => return Err(AppError::BadRequest("The verdict is human or ai".into())),
    };
    let author: Uuid = sqlx::query_scalar(sql)
        .bind(id)
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That post is gone".into()))?;
    if b.verdict == "ai" {
        let mut d = decisions::removal(author, "post", id, admin.id);
        d.reason = "ai_generated";
        decisions::record(&s, d).await?;
    } else {
        notifications::notify_own(&s, author, "ai_cleared", id).await;
    }
    // They hear the outcome, so "explain how you made it" is no longer needed.
    notifications::retract_own(&s, author, "ai_disputed", id).await;
    crate::routes::admin::audit(
        &s,
        admin.id,
        &format!("ai_verdict_{}", b.verdict),
        "post",
        id,
        &b.note,
    )
    .await?;
    Ok(Json(json!({ "ok": true })))
}

/// Admins seed the first vouched humans, and can take a badge away.
async fn admin_vouch(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let n = sqlx::query(
        "UPDATE users SET vouched_at = COALESCE(vouched_at, now()), vouch_source = 'admin' WHERE id = $1",
    )
    .bind(id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound("That account doesn't exist".into()));
    }
    crate::routes::admin::audit(&s, admin.id, "grant_vouched", "user", id, "").await?;
    Ok(Json(json!({ "vouched": true })))
}

async fn admin_unvouch(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("UPDATE users SET vouched_at = NULL, vouch_source = NULL WHERE id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    let vouched = refresh_badge(&s, id).await?;
    if !vouched {
        refresh_vouchees(&s, id).await?;
    }
    crate::routes::admin::audit(&s, admin.id, "revoke_vouched", "user", id, "").await?;
    Ok(Json(json!({ "vouched": vouched })))
}
