//! Deleting accounts, whoever asks for it: the person, an admin, or the test cleanup.
use uuid::Uuid;

use crate::{
    error::AppResult,
    hub::{self, Ended},
    routes::{
        calls,
        human::{self, refresh_badge},
    },
    state::AppState,
};

/// Deletes accounts and everything in them, then puts right what they leave behind on other
/// people's posts, groups and badges. Returns how many accounts were deleted.
pub async fn delete(s: &AppState, ids: &[Uuid]) -> AppResult<u64> {
    let mut deleted = 0;
    // A few at a time, so a long list makes progress even if the request is cut off.
    for some in ids.chunks(50) {
        deleted += delete_some(s, some).await?;
    }
    Ok(deleted)
}

async fn delete_some(s: &AppState, ids: &[Uuid]) -> AppResult<u64> {
    // While it's still known who they were talking to.
    for id in ids {
        calls::hang_up(s, *id).await;
    }
    let mut tx = s.db.begin().await?;
    // Someone with years of posts takes longer than a normal request.
    sqlx::query("SET LOCAL statement_timeout = '50s'")
        .execute(&mut *tx)
        .await?;
    // The rows go with the account, so note first whose counters they were part of.
    let posts: Vec<Uuid> = sqlx::query_scalar(
        "SELECT post_id FROM likes WHERE user_id = ANY($1) \
         UNION SELECT post_id FROM reposts WHERE user_id = ANY($1) \
         UNION SELECT post_id FROM comments WHERE author_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?;
    let comments: Vec<Uuid> =
        sqlx::query_scalar("SELECT DISTINCT comment_id FROM comment_likes WHERE user_id = ANY($1)")
            .bind(ids)
            .fetch_all(&mut *tx)
            .await?;
    let groups: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT m.conversation_id FROM conversation_members m \
         JOIN conversations c ON c.id = m.conversation_id AND c.is_group \
         WHERE m.user_id = ANY($1) AND m.role = 'admin'",
    )
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?;
    let vouched_for: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT vouchee_id FROM vouches WHERE voucher_id = ANY($1) AND NOT vouchee_id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&mut *tx)
    .await?;
    let flagged: Vec<Uuid> =
        sqlx::query_scalar("SELECT DISTINCT post_id FROM ai_flags WHERE user_id = ANY($1)")
            .bind(ids)
            .fetch_all(&mut *tx)
            .await?;
    // Copies of emails we sent them hold their address and name.
    sqlx::query(
        "DELETE FROM email_outbox WHERE user_id = ANY($1) \
         OR lower(to_email) IN (SELECT lower(email::text) FROM users WHERE id = ANY($1))",
    )
    .bind(ids)
    .execute(&mut *tx)
    .await?;
    // A report outlives what it was about, but not the words from it.
    sqlx::query("UPDATE reports SET said = NULL WHERE owner_id = ANY($1) AND said IS NOT NULL")
        .bind(ids)
        .execute(&mut *tx)
        .await?;
    let deleted = sqlx::query("DELETE FROM users WHERE id = ANY($1)")
        .bind(ids)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    sqlx::query(
        "UPDATE posts p SET \
           like_count = (SELECT count(*) FROM likes WHERE post_id = p.id), \
           repost_count = (SELECT count(*) FROM reposts WHERE post_id = p.id), \
           comment_count = (SELECT count(*) FROM comments WHERE post_id = p.id AND status = 'active' AND hidden = '') \
         WHERE p.id = ANY($1)",
    )
    .bind(&posts)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE comments c SET like_count = (SELECT count(*) FROM comment_likes WHERE comment_id = c.id) \
         WHERE c.id = ANY($1)",
    )
    .bind(&comments)
    .execute(&mut *tx)
    .await?;
    // A group whose only admin left goes to its longest-standing member.
    sqlx::query(
        "UPDATE conversation_members m SET role = 'admin' \
         FROM (SELECT DISTINCT ON (conversation_id) conversation_id, user_id FROM conversation_members \
               WHERE conversation_id = ANY($1) ORDER BY conversation_id, joined_at, user_id) first \
         WHERE m.conversation_id = first.conversation_id AND m.user_id = first.user_id \
           AND NOT EXISTS (SELECT 1 FROM conversation_members a \
                           WHERE a.conversation_id = m.conversation_id AND a.role = 'admin')",
    )
    .bind(&groups)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    human::refresh_disputes(s, &flagged).await?;
    for id in vouched_for {
        refresh_badge(s, id).await?;
    }
    for id in ids {
        hub::close(s, *id, Ended::All).await;
    }
    Ok(deleted)
}
