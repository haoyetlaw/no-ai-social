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
    auth::{AdminUser, AuthUser, MaybeUser},
    content::{self, PostView},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    state::AppState,
};

/// Vouches from vouched members needed for the badge.
pub const VOUCHES_NEEDED: i64 = 3;
/// Flags needed before a post is marked disputed.
pub const FLAGS_TO_DISPUTE: i64 = 3;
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
    crate::routes::notifications::notify(
        &s,
        target,
        user.id,
        "vouch",
        crate::routes::notifications::Target::default(),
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

/// Flag a post as looking AI-made. Enough flags mark it disputed for everyone.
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
    ratelimit::check(&s, &format!("aiflag:{}", user.id), 30, 24 * 3600).await?;
    sqlx::query(
        "INSERT INTO ai_flags (post_id, user_id, reason) VALUES ($1, $2, $3) \
         ON CONFLICT (post_id, user_id) DO UPDATE SET reason = EXCLUDED.reason",
    )
    .bind(id)
    .bind(user.id)
    .bind(&b.reason)
    .execute(&s.db)
    .await?;
    sqlx::query(
        "UPDATE posts SET ai_status = 'disputed' WHERE id = $1 AND ai_status = 'none' \
         AND (SELECT count(*) FROM ai_flags WHERE post_id = $1) >= $2",
    )
    .bind(id)
    .bind(FLAGS_TO_DISPUTE)
    .execute(&s.db)
    .await?;
    Ok(Json(content::one(&s, Some(user.id), id).await?))
}

async fn unflag(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<PostView>> {
    content::one(&s, Some(user.id), id).await?;
    sqlx::query("DELETE FROM ai_flags WHERE post_id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    sqlx::query(
        "UPDATE posts SET ai_status = 'none' WHERE id = $1 AND ai_status = 'disputed' \
         AND (SELECT count(*) FROM ai_flags WHERE post_id = $1) < $2",
    )
    .bind(id)
    .bind(FLAGS_TO_DISPUTE)
    .execute(&s.db)
    .await?;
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

/// Disputed posts waiting for a moderator, oldest first.
async fn disputes(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
) -> AppResult<Json<Vec<Dispute>>> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM posts WHERE ai_status = 'disputed' AND status = 'active' ORDER BY created_at LIMIT 100",
    )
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
    /// "human": the post stays, marked as checked. "ai": the post is removed.
    verdict: String,
    #[serde(default)]
    note: String,
}

async fn verdict(
    State(s): State<AppState>,
    AdminUser(admin): AdminUser,
    Path(id): Path<Uuid>,
    Json(b): Json<VerdictBody>,
) -> AppResult<Json<Value>> {
    let sql = match b.verdict.as_str() {
        "human" => "UPDATE posts SET ai_status = 'cleared' WHERE id = $1 AND status = 'active'",
        "ai" => "UPDATE posts SET status = 'removed', updated_at = now() WHERE id = $1 AND status = 'active'",
        _ => return Err(AppError::BadRequest("The verdict is human or ai".into())),
    };
    let n = sqlx::query(sql)
        .bind(id)
        .execute(&s.db)
        .await?
        .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound("That post is gone".into()));
    }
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
    crate::routes::admin::audit(&s, admin.id, "revoke_vouched", "user", id, "").await?;
    Ok(Json(json!({ "vouched": vouched })))
}
