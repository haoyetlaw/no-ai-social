//! Credits: name the people who made a post with you, each with a role.
//! A credit only shows once the person accepts it, so nobody can be claimed
//! as a collaborator without saying yes.
use axum::{
    extract::{Path, State},
    routing::post,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content::{self, PostView},
    error::{AppError, AppResult},
    routes::notifications::{notify, Target},
    state::AppState,
};

pub const MAX_CREDITS: usize = 10;
pub const MAX_ROLE: usize = 40;

#[derive(Deserialize, Clone)]
pub struct CreditInput {
    pub username: String,
    pub role: String,
}

pub fn router() -> Router<AppState> {
    Router::new().route("/posts/{id}/credit", post(accept).delete(decline))
}

/// Checks the list a creator sends. Returns (user id, role) pairs in order.
pub async fn resolve(
    s: &AppState,
    author: Uuid,
    list: &[CreditInput],
) -> AppResult<Vec<(Uuid, String)>> {
    if list.len() > MAX_CREDITS {
        return Err(AppError::BadRequest(format!(
            "Credit up to {MAX_CREDITS} people"
        )));
    }
    let mut out: Vec<(Uuid, String)> = vec![];
    for c in list {
        let role = c.role.trim().to_string();
        if role.is_empty() || role.chars().count() > MAX_ROLE {
            return Err(AppError::BadRequest(format!(
                "Give each credit a role of up to {MAX_ROLE} characters, like \"photography\""
            )));
        }
        let name = c.username.trim().trim_start_matches('@');
        let row: Option<(Uuid, bool)> = sqlx::query_as(
            "SELECT id, tag_policy = 'everyone' OR (tag_policy = 'following' AND EXISTS ( \
               SELECT 1 FROM follows f WHERE f.follower_id = users.id AND f.followee_id = $2 AND f.status = 'accepted')) \
             FROM users WHERE username = $1 AND status = 'active' AND NOT is_blocked($2, id)",
        )
        .bind(name)
        .bind(author)
        .fetch_optional(&s.db)
        .await?;
        let (id, open) =
            row.ok_or_else(|| AppError::BadRequest(format!("@{name} isn't on Human")))?;
        if !open && id != author {
            return Err(AppError::BadRequest(format!(
                "@{name} only accepts credits and tags from people they follow"
            )));
        }
        if id == author {
            return Err(AppError::BadRequest(
                "You're already the author. Credit the people who helped".into(),
            ));
        }
        if out.iter().any(|(u, _)| *u == id) {
            return Err(AppError::BadRequest(format!("@{name} is credited twice")));
        }
        out.push((id, role));
    }
    Ok(out)
}

/// Sends the credit requests for a newly published post.
pub async fn request(s: &AppState, author: Uuid, post: Uuid) -> AppResult<()> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT user_id FROM post_credits WHERE post_id = $1 AND accepted_at IS NULL",
    )
    .bind(post)
    .fetch_all(&s.db)
    .await?;
    for id in ids {
        notify(
            s,
            id,
            author,
            "credit",
            Target {
                post: Some(post),
                comment: None,
            },
        )
        .await;
    }
    Ok(())
}

async fn accept(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<PostView>> {
    let post = content::one(&s, Some(user.id), id).await?;
    let n = sqlx::query(
        "UPDATE post_credits SET accepted_at = COALESCE(accepted_at, now()) WHERE post_id = $1 AND user_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .execute(&s.db)
    .await?
    .rows_affected();
    if n == 0 {
        return Err(AppError::NotFound(
            "You aren't credited on this post".into(),
        ));
    }
    notify(
        &s,
        post.author.id,
        user.id,
        "credit_accept",
        Target {
            post: Some(id),
            comment: None,
        },
    )
    .await;
    Ok(Json(content::one(&s, Some(user.id), id).await?))
}

/// Turns down a credit request, or takes your name off a post later.
async fn decline(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    sqlx::query("DELETE FROM post_credits WHERE post_id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    sqlx::query(
        "DELETE FROM notifications WHERE user_id = $1 AND kind = 'credit' AND post_id = $2",
    )
    .bind(user.id)
    .bind(id)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}
