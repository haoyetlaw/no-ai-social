use std::collections::HashMap;

use axum::{
    extract::{
        ws::{Message as WsMessage, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, Query, State,
    },
    http::HeaderMap,
    response::Response,
    routing::{delete, get, post, put},
    Json, Router,
};
use chrono::{DateTime, Utc};
use futures::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::AuthUser,
    content::{self, decode_cursor, encode_cursor, PostView},
    error::{AppError, AppResult},
    hub,
    models::{UserSummary, SUMMARY_COLUMNS},
    once, ratelimit,
    routes::{calls, e2ee, group_calls},
    routes::{gifs::allowed_gif_url, posts::owned_media, stories::meant_for},
    state::AppState,
};

const MAX_GROUP: usize = 50;
const PAGE: i64 = 40;
const MAX_TEXT: usize = 4000;
const MAX_VOICE_MS: i32 = 5 * 60_000;
const MAX_PINNED: i64 = 5;
/// How long a message can be brought back after unsending it. Short, because its sealed copies
/// stay on the server until then.
const UNDO_UNSEND_SECONDS: i32 = 30;
/// How long after sending it a message can be changed. The app stops offering it then too.
const EDIT_MINUTES: i32 = 15;
/// Chats in one page of the list.
const CHATS: i64 = 100;
/// The longest a chat can be muted for before it's simply "until I turn it back on".
const MAX_MUTE_MINUTES: i32 = 366 * 24 * 60;
/// Messages being replied to that the app looks up at once.
const MAX_QUOTED: usize = 200;
/// Chats one post can be sent to at once.
const MAX_SHARE: usize = 50;
/// Shared posts and stories the app looks up at once.
const MAX_SHARED_LOOKUP: usize = 200;
/// An encrypted message carries a sealed copy for every device of everyone in the chat.
const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/conversations", get(list).post(start))
        .route(
            "/conversations/{id}",
            get(get_one).patch(rename).delete(clear),
        )
        .route("/conversations/{id}/members", post(add_members))
        .route(
            "/conversations/{id}/members/{username}",
            delete(remove_member),
        )
        .route(
            "/conversations/{id}/messages",
            get(history)
                .post(send)
                .layer(DefaultBodyLimit::max(MAX_MESSAGE_BYTES)),
        )
        .route("/conversations/{id}/read", post(mark_read))
        .route("/conversations/{id}/typing", post(typing))
        .route("/conversations/{id}/prefs", put(set_prefs))
        .route("/conversations/{id}/media", get(shared_media))
        .route(
            "/messages/{id}",
            delete(unsend)
                .put(edit)
                .layer(DefaultBodyLimit::max(MAX_MESSAGE_BYTES)),
        )
        .route("/messages/quoted", post(quoted))
        .route("/messages/{id}/restore", post(undo_unsend))
        .route(
            "/messages/{id}/reaction",
            put(react_to_message).delete(unreact_message),
        )
        .route("/messages/shared", post(shared_things))
        .route("/posts/{id}/share", post(share_post))
        .route("/ws/ticket", post(ws_ticket))
        .route("/stories/{id}/reply", post(reply_to_story))
        .route("/ws", get(ws))
}

#[derive(Serialize, Clone)]
pub struct Member {
    #[serde(flatten)]
    user: UserSummary,
    role: String,
    /// When this member last opened the chat, for "Seen" receipts.
    last_read_at: DateTime<Utc>,
}

#[derive(Serialize, Clone)]
pub struct MessageView {
    id: Uuid,
    conversation_id: Uuid,
    sender: Option<UserSummary>,
    kind: String,
    body: String,
    attachment_url: Option<String>,
    duration_ms: Option<i32>,
    post: Option<PostView>,
    post_unavailable: bool,
    /// The story this message replies or reacts to, if any.
    story: Option<Value>,
    /// The earlier message this one replies to: {id, sender, kind, body, deleted, encrypted, edited_at}.
    reply_to: Option<Value>,
    /// Who reacted with what: [{user_id, username, emoji}]. In an encrypted chat `emoji` is
    /// empty and the reaction has `encrypted`, `sender_key` and the viewer's `envelopes`.
    reactions: Vec<Value>,
    created_at: DateTime<Utc>,
    /// When the sender last changed it.
    edited_at: Option<DateTime<Utc>>,
    /// Passed on from another chat. Sealed messages say so inside, where only the app can read it.
    forwarded: bool,
    deleted: bool,
    /// End-to-end encrypted: `body` is empty. The message is in `sealed`, and its key is in
    /// `envelopes`, sealed for each of the viewer's devices. (Older messages have no
    /// `sealed`; their text is in the envelopes.) The server can't read either.
    encrypted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    sealed: Option<Value>,
    /// The sender's device and its public key, needed to open the envelope.
    #[serde(skip_serializing_if = "Option::is_none")]
    sender_device: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sender_key: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    envelopes: Vec<Value>,
}

#[derive(Serialize)]
struct ConversationView {
    id: Uuid,
    is_group: bool,
    title: String,
    members: Vec<Member>,
    last_message: Option<MessageView>,
    unread_count: i64,
    last_message_at: DateTime<Utc>,
    /// The viewer's own settings for this chat.
    pinned: bool,
    muted: bool,
    /// When the sound comes back, if it was muted for a while.
    muted_until: Option<DateTime<Utc>>,
    marked_unread: bool,
}

#[derive(sqlx::FromRow)]
struct MessageRow {
    id: Uuid,
    conversation_id: Uuid,
    sender_id: Option<Uuid>,
    kind: String,
    body: String,
    attachment_url: Option<String>,
    duration_ms: Option<i32>,
    post_id: Option<Uuid>,
    story_id: Option<Uuid>,
    reply_to: Option<Uuid>,
    created_at: DateTime<Utc>,
    edited_at: Option<DateTime<Utc>>,
    forwarded: bool,
    deleted_at: Option<DateTime<Utc>>,
    encrypted: bool,
    sender_device: Option<Uuid>,
    sealed_nonce: Option<String>,
    sealed_body: Option<String>,
}

const MSG_COLS: &str = "id, conversation_id, sender_id, kind, body, attachment_url, duration_ms, post_id, story_id, reply_to, created_at, edited_at, forwarded, deleted_at, encrypted, sender_device, sealed_nonce, sealed_body";

/// Reactions by the person looking at them and the message they're on.
type ReactionsFor = HashMap<(Uuid, Uuid), Vec<Value>>;

/// Reactions on these messages, as each of these people gets them: a sealed one comes only
/// with the envelopes for their own devices.
async fn reactions_for(s: &AppState, viewers: &[Uuid], ids: &[Uuid]) -> AppResult<ReactionsFor> {
    /// message, who reacted, their name, the emoji, and the key it was sealed with instead.
    type Row = (Uuid, Uuid, String, Option<String>, Option<String>);
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT r.message_id, r.user_id, u.username::text, r.emoji, d.public_key FROM message_reactions r \
         JOIN users u ON u.id = r.user_id LEFT JOIN e2ee_devices d ON d.id = r.sender_device \
         WHERE r.message_id = ANY($1) ORDER BY r.created_at",
    )
    .bind(ids)
    .fetch_all(&s.db)
    .await?;
    let mut envelopes: HashMap<(Uuid, Uuid, Uuid), Vec<Value>> = HashMap::new();
    if rows.iter().any(|r| r.4.is_some()) {
        let sealed: Vec<(Uuid, Uuid, Uuid, Uuid, String, String)> = sqlx::query_as(
            "SELECT d.user_id, e.message_id, e.user_id, e.device_id, e.nonce, e.ciphertext FROM reaction_envelopes e \
             JOIN e2ee_devices d ON d.id = e.device_id WHERE e.message_id = ANY($1) AND d.user_id = ANY($2)",
        )
        .bind(ids)
        .bind(viewers)
        .fetch_all(&s.db)
        .await?;
        for (viewer, mid, by, device, nonce, ct) in sealed {
            envelopes
                .entry((viewer, mid, by))
                .or_default()
                .push(json!({ "device_id": device, "nonce": nonce, "ciphertext": ct }));
        }
    }
    let mut map = ReactionsFor::new();
    for viewer in viewers {
        for (mid, by, name, emoji, key) in &rows {
            let mut item =
                json!({ "user_id": by, "username": name, "emoji": emoji.as_deref().unwrap_or("") });
            if let Some(key) = key {
                item["encrypted"] = json!(true);
                item["sender_key"] = json!(key);
                item["envelopes"] =
                    json!(envelopes.remove(&(*viewer, *mid, *by)).unwrap_or_default());
            }
            map.entry((*viewer, *mid)).or_default().push(item);
        }
    }
    Ok(map)
}

/// Short previews of the messages being replied to.
async fn reply_previews(s: &AppState, ids: &[Uuid]) -> AppResult<HashMap<Uuid, Value>> {
    if ids.is_empty() {
        return Ok(Default::default());
    }
    /// message, sender, kind, words, unsent, encrypted, last changed.
    type Row = (
        Uuid,
        Option<String>,
        String,
        String,
        bool,
        bool,
        Option<DateTime<Utc>>,
    );
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT m.id, u.username::text, m.kind, left(m.body, 140), m.deleted_at IS NOT NULL, m.encrypted, m.edited_at \
         FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id = ANY($1)",
    )
    .bind(ids)
    .fetch_all(&s.db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, sender, kind, body, deleted, encrypted, edited_at)| {
            let body = if deleted { String::new() } else { body };
            (
                id,
                json!({ "id": id, "sender": sender, "kind": kind, "body": body, "deleted": deleted, "encrypted": encrypted, "edited_at": edited_at }),
            )
        })
        .collect())
}

async fn summaries(s: &AppState, ids: &[Uuid]) -> AppResult<Vec<UserSummary>> {
    Ok(
        sqlx::query_as::<_, UserSummary>(sqlx::AssertSqlSafe(format!(
            "SELECT {SUMMARY_COLUMNS} FROM users u WHERE u.id = ANY($1)"
        )))
        .bind(ids)
        .fetch_all(&s.db)
        .await?,
    )
}

/// id, url, thumbnail, media type, author, expired.
type StoryRow = (Uuid, String, Option<String>, String, String, bool);

/// The stories out of these that the viewer may still see, for showing next to a reply. The same
/// rule as for watching one: a reply isn't a way to keep someone's photo after its 24 hours, or
/// after they blocked you or went private.
async fn stories_for(s: &AppState, viewer: Uuid, ids: &[Uuid]) -> AppResult<Vec<StoryRow>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT st.id, m.url, m.thumb_url, m.media_type, u.username::text, st.expires_at < now() \
         FROM stories st JOIN media m ON m.id = st.media_id JOIN users u ON u.id = st.author_id \
         WHERE st.id = ANY($1) AND st.status = 'active' AND (st.author_id = $2 OR (can_see($2, st.author_id) AND {} \
           AND (st.expires_at > now() OR EXISTS (SELECT 1 FROM highlight_items h WHERE h.story_id = st.id))))",
        meant_for("st", "$2")
    )))
    .bind(ids)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?)
}

fn story_view(stories: &[StoryRow], id: Uuid) -> Value {
    match stories.iter().find(|x| x.0 == id) {
        Some((id, url, thumb, kind, author, expired)) => json!({
            "id": id, "url": url, "thumb_url": thumb, "media_type": kind,
            "author": author, "expired": expired,
        }),
        None => json!({ "id": id, "expired": true, "unavailable": true }),
    }
}

#[derive(Deserialize)]
struct SharedThings {
    #[serde(default)]
    posts: Vec<Uuid>,
    #[serde(default)]
    stories: Vec<Uuid>,
}

/// The posts and stories named inside encrypted messages. Only the app can read which ones they
/// are, so it asks for them here, and gets what this person may see. Nothing about it is kept.
/// It's a POST so that the ids stay out of the web server's log.
async fn shared_things(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<SharedThings>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("sharedthings:{}", user.id), 3000, 3600).await?;
    if b.posts.len() + b.stories.len() > MAX_SHARED_LOOKUP {
        return Err(AppError::BadRequest(format!(
            "Ask for up to {MAX_SHARED_LOOKUP} at once"
        )));
    }
    let posts = content::hydrate(&s, Some(user.id), &b.posts).await?;
    let found = stories_for(&s, user.id, &b.stories).await?;
    let stories: Vec<Value> = b.stories.iter().map(|id| story_view(&found, *id)).collect();
    Ok(Json(json!({ "posts": posts, "stories": stories })))
}

async fn to_views(
    s: &AppState,
    viewer: Uuid,
    rows: Vec<MessageRow>,
) -> AppResult<Vec<MessageView>> {
    let mut sender_ids: Vec<Uuid> = rows.iter().filter_map(|r| r.sender_id).collect();
    sender_ids.sort();
    sender_ids.dedup();
    let senders = summaries(s, &sender_ids).await?;
    let post_ids: Vec<Uuid> = rows
        .iter()
        .filter(|r| r.deleted_at.is_none())
        .filter_map(|r| r.post_id)
        .collect();
    let posts = content::hydrate(s, Some(viewer), &post_ids).await?;
    let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let mut reactions = reactions_for(s, &[viewer], &ids).await?;
    let reply_ids: Vec<Uuid> = rows.iter().filter_map(|r| r.reply_to).collect();
    let replies = reply_previews(s, &reply_ids).await?;
    let sealed: Vec<Uuid> = rows
        .iter()
        .filter(|r| r.encrypted && r.deleted_at.is_none())
        .map(|r| r.id)
        .collect();
    let mut envelopes = e2ee::envelopes_for(s, viewer, &sealed).await?;
    let device_ids: Vec<Uuid> = rows.iter().filter_map(|r| r.sender_device).collect();
    let keys: HashMap<Uuid, String> = if device_ids.is_empty() {
        Default::default()
    } else {
        sqlx::query_as::<_, (Uuid, String)>(
            "SELECT id, public_key FROM e2ee_devices WHERE id = ANY($1)",
        )
        .bind(&device_ids)
        .fetch_all(&s.db)
        .await?
        .into_iter()
        .collect()
    };
    let story_ids: Vec<Uuid> = rows.iter().filter_map(|r| r.story_id).collect();
    let stories = stories_for(s, viewer, &story_ids).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let deleted = r.deleted_at.is_some();
            let post = if deleted {
                None
            } else {
                r.post_id
                    .and_then(|p| posts.iter().find(|x| x.id == p).cloned())
            };
            MessageView {
                id: r.id,
                conversation_id: r.conversation_id,
                sender: r
                    .sender_id
                    .and_then(|id| senders.iter().find(|u| u.id == id).cloned()),
                kind: r.kind.clone(),
                body: if deleted { String::new() } else { r.body },
                attachment_url: if deleted { None } else { r.attachment_url },
                duration_ms: r.duration_ms,
                post_unavailable: r.kind == "post" && post.is_none() && !deleted,
                post,
                story: r
                    .story_id
                    .filter(|_| !deleted)
                    .map(|sid| story_view(&stories, sid)),
                reply_to: r
                    .reply_to
                    .filter(|_| !deleted)
                    .and_then(|id| replies.get(&id).cloned()),
                reactions: if deleted {
                    vec![]
                } else {
                    reactions.remove(&(viewer, r.id)).unwrap_or_default()
                },
                created_at: r.created_at,
                edited_at: r.edited_at.filter(|_| !deleted),
                forwarded: r.forwarded && !deleted,
                deleted,
                encrypted: r.encrypted,
                sealed: r
                    .sealed_nonce
                    .zip(r.sealed_body)
                    .filter(|_| !deleted)
                    .map(|(nonce, ct)| json!({ "nonce": nonce, "ciphertext": ct })),
                sender_key: r.sender_device.and_then(|d| keys.get(&d).cloned()),
                sender_device: r.sender_device,
                envelopes: if deleted {
                    vec![]
                } else {
                    envelopes.remove(&r.id).unwrap_or_default()
                },
            }
        })
        .collect())
}

/// Checks membership and returns the member ids.
async fn members_of(s: &AppState, conv: Uuid, user: Uuid) -> AppResult<Vec<Uuid>> {
    let ids: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conv)
            .fetch_all(&s.db)
            .await?;
    if !ids.contains(&user) {
        return Err(AppError::NotFound("That chat doesn't exist".into()));
    }
    Ok(ids)
}

/// What this person deleted of the chat: they only see messages sent after this.
async fn cleared_at(s: &AppState, conv: Uuid, user: Uuid) -> AppResult<DateTime<Utc>> {
    let at: Option<DateTime<Utc>> = sqlx::query_scalar(
        "SELECT cleared_at FROM conversation_members WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conv)
    .bind(user)
    .fetch_optional(&s.db)
    .await?
    .flatten();
    Ok(at.unwrap_or(DateTime::UNIX_EPOCH))
}

async fn is_group(s: &AppState, conv: Uuid) -> AppResult<bool> {
    Ok(
        sqlx::query_scalar("SELECT is_group FROM conversations WHERE id = $1")
            .bind(conv)
            .fetch_one(&s.db)
            .await?,
    )
}

/// Whether this is a one-to-one chat where either of the two blocked the other.
async fn is_blocked_chat(s: &AppState, conv: Uuid, user: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM conversations c JOIN conversation_members o ON o.conversation_id = c.id \
         WHERE c.id = $1 AND NOT c.is_group AND o.user_id <> $2 AND is_blocked($2, o.user_id))",
    )
    .bind(conv)
    .bind(user)
    .fetch_one(&s.db)
    .await?)
}

async fn view_conversation(s: &AppState, viewer: Uuid, id: Uuid) -> AppResult<ConversationView> {
    view_conversations(s, viewer, &[id])
        .await?
        .pop()
        .ok_or_else(|| AppError::NotFound("That chat doesn't exist".into()))
}

/// Loads chats in the given order, with a fixed number of queries however many there are.
/// A call someone took part in or declined is no news to them, so it isn't counted as unread.
async fn view_conversations(
    s: &AppState,
    viewer: Uuid,
    ids: &[Uuid],
) -> AppResult<Vec<ConversationView>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let chats: Vec<(Uuid, bool, String, DateTime<Utc>, i64)> = sqlx::query_as(
        "SELECT c.id, c.is_group, c.title, c.last_message_at, \
           (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id AND m.created_at > greatest(cm.last_read_at, cm.cleared_at) \
              AND m.sender_id IS DISTINCT FROM $2 AND m.deleted_at IS NULL \
              AND CASE WHEN m.kind <> 'call' THEN true \
                  WHEN m.body::jsonb->>'group' = 'true' THEN NOT EXISTS (SELECT 1 FROM group_call_people p \
                    WHERE p.call_id = (m.body::jsonb->>'call_id')::uuid AND p.user_id = $2 AND p.joined_at IS NOT NULL) \
                  ELSE m.body::jsonb->>'status' NOT IN ('ended', 'declined') END) \
         FROM conversations c \
         LEFT JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2 \
         WHERE c.id = ANY($1)",
    )
    .bind(ids)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    /// chat, person, role, last read, pinned, muted, until when, marked as unread.
    type MemberRow = (
        Uuid,
        Uuid,
        String,
        DateTime<Utc>,
        bool,
        bool,
        Option<DateTime<Utc>>,
        bool,
    );
    let rows: Vec<MemberRow> = sqlx::query_as(
        "SELECT conversation_id, user_id, role, CASE WHEN user_id = $2 THEN last_read_at ELSE COALESCE(shown_read_at, last_read_at) END, \
           pinned_at IS NOT NULL, is_muted(cm), muted_until, marked_unread \
         FROM conversation_members cm WHERE conversation_id = ANY($1) ORDER BY joined_at, user_id",
    )
    .bind(ids)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    let mut people: Vec<Uuid> = rows.iter().map(|r| r.1).collect();
    people.sort();
    people.dedup();
    let users: HashMap<Uuid, UserSummary> = summaries(s, &people)
        .await?
        .into_iter()
        .map(|u| (u.id, u))
        .collect();
    let last = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "SELECT m.* FROM unnest($1::uuid[]) AS c(id) CROSS JOIN LATERAL \
           (SELECT {MSG_COLS} FROM messages WHERE conversation_id = c.id AND created_at > coalesce( \
             (SELECT cleared_at FROM conversation_members WHERE conversation_id = c.id AND user_id = $2), '-infinity') \
            ORDER BY created_at DESC, id DESC LIMIT 1) m"
    )))
    .bind(ids)
    .bind(viewer)
    .fetch_all(&s.db)
    .await?;
    let mut last: HashMap<Uuid, MessageView> = to_views(s, viewer, last)
        .await?
        .into_iter()
        .map(|m| (m.conversation_id, m))
        .collect();
    let mut views: HashMap<Uuid, ConversationView> = chats
        .into_iter()
        .map(|(id, is_group, title, last_message_at, unread_count)| {
            let view = ConversationView {
                id,
                is_group,
                title,
                members: vec![],
                last_message: last.remove(&id),
                unread_count,
                last_message_at,
                pinned: false,
                muted: false,
                muted_until: None,
                marked_unread: false,
            };
            (id, view)
        })
        .collect();
    for (conv, uid, role, last_read_at, pinned, muted, muted_until, marked_unread) in rows {
        let Some(v) = views.get_mut(&conv) else {
            continue;
        };
        if uid == viewer {
            (v.pinned, v.muted, v.marked_unread) = (pinned, muted, marked_unread);
            v.muted_until = muted_until.filter(|_| muted);
        }
        if let Some(user) = users.get(&uid).cloned() {
            v.members.push(Member {
                user,
                role,
                last_read_at,
            });
        }
    }
    Ok(ids.iter().filter_map(|id| views.remove(id)).collect())
}

#[derive(Deserialize)]
struct ChatsPage {
    /// The `last_message_at` of the last chat you have, for the ones that have been quiet longer.
    before: Option<DateTime<Utc>>,
}

/// Your chats: pinned ones first, then by their last message. Deleted ones stay out until
/// someone writes again, or until you open and pin one.
async fn list(
    State(s): State<AppState>,
    user: AuthUser,
    Query(q): Query<ChatsPage>,
) -> AppResult<Json<Vec<ConversationView>>> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT c.id FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $1 \
         WHERE (cm.cleared_at IS NULL OR c.last_message_at > cm.cleared_at OR cm.pinned_at IS NOT NULL) \
           AND ($2::timestamptz IS NULL OR (c.last_message_at < $2 AND cm.pinned_at IS NULL)) \
         ORDER BY cm.pinned_at DESC NULLS LAST, c.last_message_at DESC LIMIT $3",
    )
    .bind(user.id)
    .bind(q.before)
    .bind(CHATS)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(view_conversations(&s, user.id, &ids).await?))
}

async fn get_one(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<ConversationView>> {
    members_of(&s, id, user.id).await?;
    Ok(Json(view_conversation(&s, user.id, id).await?))
}

/// Resolves usernames and checks the sender may message each person:
/// public accounts, or anyone who follows the sender or is followed by them.
async fn reachable(s: &AppState, sender: Uuid, usernames: &[String]) -> AppResult<Vec<Uuid>> {
    let names: Vec<String> = usernames
        .iter()
        .map(|n| n.trim().trim_start_matches('@').to_lowercase())
        .collect();
    let rows: Vec<(Uuid, String, bool, bool)> = sqlx::query_as(
        "SELECT u.id, u.username::text, (NOT u.is_private OR EXISTS (SELECT 1 FROM follows f WHERE \
            f.status = 'accepted' AND ((f.follower_id = $2 AND f.followee_id = u.id) OR (f.follower_id = u.id AND f.followee_id = $2)))), \
           (u.id = $2 OR u.dm_policy = 'everyone' OR (u.dm_policy = 'following' AND EXISTS (SELECT 1 FROM follows f WHERE \
            f.status = 'accepted' AND f.follower_id = u.id AND f.followee_id = $2)) \
            OR EXISTS (SELECT 1 FROM conversation_members a JOIN conversation_members b ON a.conversation_id = b.conversation_id \
              JOIN conversations c ON c.id = a.conversation_id WHERE c.dm_key IS NOT NULL AND a.user_id = u.id AND b.user_id = $2)) \
         FROM users u WHERE u.username = ANY($1::citext[]) AND u.status = 'active' AND NOT is_blocked($2, u.id)",
    )
    .bind(&names)
    .bind(sender)
    .fetch_all(&s.db)
    .await?;
    let mut ids = vec![];
    for n in &names {
        match rows.iter().find(|r| &r.1 == n) {
            None => return Err(AppError::NotFound(format!("@{n} doesn't exist"))),
            Some((_, _, false, _)) => {
                return Err(AppError::Forbidden(format!(
                    "You can't message @{n} until one of you follows the other"
                )))
            }
            Some((_, _, true, false)) => {
                return Err(AppError::Forbidden(format!(
                    "@{n} isn't taking new messages from you"
                )))
            }
            Some((id, _, true, true)) => {
                if *id != sender && !ids.contains(id) {
                    ids.push(*id)
                }
            }
        }
    }
    Ok(ids)
}

/// Finds or creates the one-to-one chat between two people.
async fn dm_between(s: &AppState, a: Uuid, b: Uuid) -> AppResult<Uuid> {
    let mut pair = [a, b];
    pair.sort();
    let key = format!("{}:{}", pair[0], pair[1]);
    if let Some(id) =
        sqlx::query_scalar::<_, Uuid>("SELECT id FROM conversations WHERE dm_key = $1")
            .bind(&key)
            .fetch_optional(&s.db)
            .await?
    {
        return Ok(id);
    }
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO conversations (id, is_group, dm_key, created_by) VALUES ($1, false, $2, $3) ON CONFLICT (dm_key) DO NOTHING RETURNING id",
    )
    .bind(id)
    .bind(&key)
    .bind(a)
    .fetch_optional(&mut *tx)
    .await?;
    if inserted.is_none() {
        tx.rollback().await?;
        return Ok(
            sqlx::query_scalar("SELECT id FROM conversations WHERE dm_key = $1")
                .bind(&key)
                .fetch_one(&s.db)
                .await?,
        );
    }
    sqlx::query(
        "INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1,$2), ($1,$3)",
    )
    .bind(id)
    .bind(a)
    .bind(b)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(id)
}

#[derive(Deserialize)]
struct Start {
    usernames: Vec<String>,
    #[serde(default)]
    title: String,
}

/// One username opens (or reopens) a direct chat. Two or more start a group.
async fn start(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Start>,
) -> AppResult<Json<ConversationView>> {
    ratelimit::check(&s, &format!("conv:{}", user.id), 100, 3600).await?;
    let others = reachable(&s, user.id, &b.usernames).await?;
    if others.is_empty() {
        return Err(AppError::BadRequest("Pick someone to message".into()));
    }
    let id = if others.len() == 1 && b.title.trim().is_empty() {
        dm_between(&s, user.id, others[0]).await?
    } else {
        if others.len() + 1 > MAX_GROUP {
            return Err(AppError::BadRequest(format!(
                "Groups can have at most {MAX_GROUP} people"
            )));
        }
        let id = Uuid::now_v7();
        let title: String = b.title.trim().chars().take(60).collect();
        let mut tx = s.db.begin().await?;
        sqlx::query(
            "INSERT INTO conversations (id, is_group, title, created_by) VALUES ($1, true, $2, $3)",
        )
        .bind(id)
        .bind(&title)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ($1, $2, 'admin')")
            .bind(id)
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) SELECT $1, unnest($2::uuid[])")
            .bind(id)
            .bind(&others)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        system_message(&s, id, user.id, "created the group").await?;
        id
    };
    Ok(Json(view_conversation(&s, user.id, id).await?))
}

async fn is_group_admin(s: &AppState, conv: Uuid, user: Uuid) -> AppResult<bool> {
    let row: Option<(bool, String)> = sqlx::query_as(
        "SELECT c.is_group, cm.role FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id WHERE c.id = $1 AND cm.user_id = $2",
    )
    .bind(conv)
    .bind(user)
    .fetch_optional(&s.db)
    .await?;
    match row {
        None => Err(AppError::NotFound("That chat doesn't exist".into())),
        Some((false, _)) => Err(AppError::BadRequest("This is a one-to-one chat".into())),
        Some((true, role)) => Ok(role == "admin"),
    }
}

#[derive(Deserialize)]
struct Rename {
    title: String,
}

async fn rename(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Rename>,
) -> AppResult<Json<ConversationView>> {
    ratelimit::check(&s, &format!("group:{}", user.id), 60, 3600).await?;
    is_group_admin(&s, id, user.id).await?; // any member may rename
    let title: String = b.title.trim().chars().take(60).collect();
    sqlx::query("UPDATE conversations SET title = $2 WHERE id = $1")
        .bind(id)
        .bind(&title)
        .execute(&s.db)
        .await?;
    system_message(&s, id, user.id, &format!("named the group \"{title}\"")).await?;
    Ok(Json(view_conversation(&s, user.id, id).await?))
}

#[derive(Deserialize)]
struct AddMembers {
    usernames: Vec<String>,
}

async fn add_members(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<AddMembers>,
) -> AppResult<Json<ConversationView>> {
    ratelimit::check(&s, &format!("group:{}", user.id), 60, 3600).await?;
    is_group_admin(&s, id, user.id).await?;
    let ids = reachable(&s, user.id, &b.usernames).await?;
    let current = members_of(&s, id, user.id).await?;
    let new: Vec<Uuid> = ids.into_iter().filter(|u| !current.contains(u)).collect();
    if current.len() + new.len() > MAX_GROUP {
        return Err(AppError::BadRequest(format!(
            "Groups can have at most {MAX_GROUP} people"
        )));
    }
    sqlx::query("INSERT INTO conversation_members (conversation_id, user_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING")
        .bind(id)
        .bind(&new)
        .execute(&s.db)
        .await?;
    let names: Vec<String> = summaries(&s, &new)
        .await?
        .into_iter()
        .map(|u| format!("@{}", u.username))
        .collect();
    if !names.is_empty() {
        system_message(&s, id, user.id, &format!("added {}", names.join(", "))).await?;
    }
    Ok(Json(view_conversation(&s, user.id, id).await?))
}

/// Leave a group (your own username), or remove someone (group admins only).
async fn remove_member(
    State(s): State<AppState>,
    user: AuthUser,
    Path((id, username)): Path<(Uuid, String)>,
) -> AppResult<Json<Value>> {
    let admin = is_group_admin(&s, id, user.id).await?;
    let target: Uuid = sqlx::query_scalar("SELECT id FROM users WHERE username = $1")
        .bind(username.trim())
        .fetch_optional(&s.db)
        .await?
        .ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))?;
    if target != user.id && !admin {
        return Err(AppError::Forbidden(
            "Only group admins can remove people".into(),
        ));
    }
    let removed =
        sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(id)
            .bind(target)
            .execute(&s.db)
            .await?
            .rows_affected();
    if removed == 0 {
        return Err(AppError::NotFound("They aren't in this group".into()));
    }
    group_calls::left_group(&s, id, target).await?;
    // Keep the group usable: promote someone if the last admin left.
    sqlx::query(
        "UPDATE conversation_members SET role = 'admin' WHERE conversation_id = $1 AND user_id = \
           (SELECT user_id FROM conversation_members WHERE conversation_id = $1 ORDER BY joined_at LIMIT 1) \
         AND NOT EXISTS (SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND role = 'admin')",
    )
    .bind(id)
    .execute(&s.db)
    .await?;
    let text = if target == user.id {
        "left the group".to_string()
    } else {
        format!("removed @{}", username.trim())
    };
    system_message(&s, id, user.id, &text).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct HistoryPage {
    /// Messages older than this cursor. Without any of these, the newest ones.
    before: Option<String>,
    /// Messages newer than this cursor.
    after: Option<String>,
    /// The messages on both sides of this one, such as a search result.
    around: Option<Uuid>,
}

/// Messages, newest first, in pages. `next_cursor` leads to older ones. Pages that may have
/// newer ones after them (`after` and `around`) also carry `newer_cursor`.
async fn history(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Query(q): Query<HistoryPage>,
) -> AppResult<Json<Value>> {
    members_of(&s, id, user.id).await?;
    let since = cleared_at(&s, id, user.id).await?;
    let mut newer = vec![];
    let mut older = vec![];
    if q.after.is_some() || q.around.is_some() {
        let from = match q.around {
            Some(m) => sqlx::query_as(
                "SELECT created_at, id FROM messages WHERE id = $1 AND conversation_id = $2 AND created_at > $3",
            )
            .bind(m)
            .bind(id)
            .bind(since)
            .fetch_optional(&s.db)
            .await?
            .ok_or_else(|| AppError::NotFound("That message is gone".into()))?,
            None => decode_cursor(q.after.as_deref())?,
        };
        newer = newer_than(&s, id, from, since).await?;
        if q.around.is_some() {
            older = older_than(&s, id, from, true, since, PAGE).await?;
        }
    } else {
        older = older_than(
            &s,
            id,
            decode_cursor(q.before.as_deref())?,
            false,
            since,
            PAGE,
        )
        .await?;
    }
    let cursor = |r: Option<&MessageRow>| r.map(|r| encode_cursor(r.created_at, r.id));
    let next = (older.len() as i64 == PAGE)
        .then(|| cursor(older.last()))
        .flatten();
    let newer_cursor = (newer.len() as i64 == PAGE)
        .then(|| cursor(newer.last()))
        .flatten();
    newer.reverse();
    newer.extend(older);
    let items = to_views(&s, user.id, newer).await?;
    Ok(Json(
        json!({ "items": items, "next_cursor": next, "newer_cursor": newer_cursor }),
    ))
}

/// One page of a chat for one of its members, newest first, for the data download.
pub async fn page(
    s: &AppState,
    viewer: Uuid,
    id: Uuid,
    before: Option<&str>,
    size: i64,
) -> AppResult<Value> {
    members_of(s, id, viewer).await?;
    let since = cleared_at(s, id, viewer).await?;
    let rows = older_than(s, id, decode_cursor(before)?, false, since, size).await?;
    let next = (rows.len() as i64 == size)
        .then(|| rows.last().map(|r| encode_cursor(r.created_at, r.id)))
        .flatten();
    let items = to_views(s, viewer, rows).await?;
    Ok(json!({ "items": items, "next_cursor": next }))
}

/// One page going back from a place in the chat, newest first.
async fn older_than(
    s: &AppState,
    conv: Uuid,
    (at, id): (DateTime<Utc>, Uuid),
    including: bool,
    since: DateTime<Utc>,
    size: i64,
) -> AppResult<Vec<MessageRow>> {
    let op = if including { "<=" } else { "<" };
    Ok(sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {MSG_COLS} FROM messages WHERE conversation_id = $1 AND (created_at, id) {op} ($2, $3) AND created_at > $4 \
         ORDER BY created_at DESC, id DESC LIMIT $5"
    )))
    .bind(conv)
    .bind(at)
    .bind(id)
    .bind(since)
    .bind(size)
    .fetch_all(&s.db)
    .await?)
}

/// One page going forward from a place in the chat, oldest first.
async fn newer_than(
    s: &AppState,
    conv: Uuid,
    (at, id): (DateTime<Utc>, Uuid),
    since: DateTime<Utc>,
) -> AppResult<Vec<MessageRow>> {
    Ok(sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {MSG_COLS} FROM messages WHERE conversation_id = $1 AND (created_at, id) > ($2, $3) AND created_at > $4 \
         ORDER BY created_at, id LIMIT $5"
    )))
    .bind(conv)
    .bind(at)
    .bind(id)
    .bind(since)
    .bind(PAGE)
    .fetch_all(&s.db)
    .await?)
}

#[derive(Deserialize)]
struct Prefs {
    pinned: Option<bool>,
    muted: Option<bool>,
    /// With `muted`: only for this long.
    mute_minutes: Option<i32>,
    /// True marks a chat you've read as unread. Opening it takes that away.
    unread: Option<bool>,
}

/// Pins a chat to the top of your list, mutes it or marks it as unread. Only changes your own view.
async fn set_prefs(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Prefs>,
) -> AppResult<Json<ConversationView>> {
    members_of(&s, id, user.id).await?;
    if let Some(pin) = b.pinned {
        if pin {
            let count: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM conversation_members WHERE user_id = $1 AND pinned_at IS NOT NULL AND conversation_id <> $2",
            )
            .bind(user.id)
            .bind(id)
            .fetch_one(&s.db)
            .await?;
            if count >= MAX_PINNED {
                return Err(AppError::BadRequest(format!(
                    "You can pin up to {MAX_PINNED} chats. Unpin one first."
                )));
            }
        }
        sqlx::query(
            "UPDATE conversation_members SET pinned_at = CASE WHEN $3 THEN coalesce(pinned_at, now()) END \
             WHERE conversation_id = $1 AND user_id = $2",
        )
        .bind(id)
        .bind(user.id)
        .bind(pin)
        .execute(&s.db)
        .await?;
    }
    if let Some(mute) = b.muted {
        sqlx::query("UPDATE conversation_members SET muted = $3, muted_until = now() + make_interval(mins => $4) WHERE conversation_id = $1 AND user_id = $2")
            .bind(id)
            .bind(user.id)
            .bind(mute)
            .bind(b.mute_minutes.filter(|_| mute).map(|m| m.clamp(1, MAX_MUTE_MINUTES)))
            .execute(&s.db)
            .await?;
    }
    if let Some(unread) = b.unread {
        sqlx::query(
            "UPDATE conversation_members SET marked_unread = $3 WHERE conversation_id = $1 AND user_id = $2",
        )
        .bind(id)
        .bind(user.id)
        .bind(unread)
        .execute(&s.db)
        .await?;
    }
    // Your other tabs and devices show it too.
    hub::publish(
        &s,
        &[user.id],
        &json!({ "type": "prefs", "conversation_id": id }),
    )
    .await;
    Ok(Json(view_conversation(&s, user.id, id).await?))
}

/// Photos, videos and GIFs sent in a chat, newest first, for the details panel. Encrypted
/// ones come as the whole `message`, which the app opens itself.
async fn shared_media(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    members_of(&s, id, user.id).await?;
    let since = cleared_at(&s, id, user.id).await?;
    let rows = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {MSG_COLS} FROM messages \
         WHERE conversation_id = $1 AND kind IN ('image','video','gif') AND deleted_at IS NULL \
         AND (attachment_url IS NOT NULL OR encrypted) AND created_at > $2 ORDER BY created_at DESC LIMIT 60"
    )))
    .bind(id)
    .bind(since)
    .fetch_all(&s.db)
    .await?;
    let items: Vec<Value> = to_views(&s, user.id, rows)
        .await?
        .into_iter()
        .map(|m| {
            let mut item = json!({ "id": m.id, "kind": m.kind, "url": m.attachment_url, "created_at": m.created_at });
            if m.encrypted {
                item["message"] = json!(m);
            }
            item
        })
        .collect();
    Ok(Json(json!({ "items": items })))
}

#[derive(Deserialize, Default)]
pub struct NewMessage {
    pub kind: String,
    #[serde(default)]
    pub body: String,
    pub media_id: Option<Uuid>,
    pub gif_url: Option<String>,
    /// An image sticker (from /stickers) instead of an emoji sticker.
    pub sticker_id: Option<Uuid>,
    pub post_id: Option<Uuid>,
    /// An earlier message in the same chat that this one answers.
    pub reply_to: Option<Uuid>,
    /// Set by the story reply route only, never from the request body.
    #[serde(skip)]
    pub story_id: Option<Uuid>,
    /// End-to-end encrypted: the encrypted message, its key sealed once per device of
    /// everyone in the chat, and the device that sealed it. `body` stays empty.
    pub sealed: Option<e2ee::SealedBody>,
    #[serde(default)]
    pub envelopes: Option<Vec<e2ee::Envelope>>,
    pub sender_device: Option<Uuid>,
    /// Passed on from another chat. A sealed message has this inside instead.
    #[serde(default)]
    pub forwarded: bool,
    /// The encrypted photo, video or voice message (from POST /media/sealed).
    pub file_id: Option<Uuid>,
    /// The app's own key for this message (`X-Request-Key`), so it's only ever stored once.
    #[serde(skip)]
    pub request_key: Option<Uuid>,
}

/// Whether an encrypted message has the right parts for its kind. Kinds with a file need
/// one; nothing may name its content in the clear.
fn check_sealed_shape(m: &NewMessage, is_group: bool) -> Result<(), &'static str> {
    let has_file = matches!(m.kind.as_str(), "image" | "video" | "voice");
    if !has_file && !matches!(m.kind.as_str(), "text" | "sticker" | "gif" | "post") {
        return Err("That kind of message can't be end-to-end encrypted");
    }
    if !m.body.trim().is_empty()
        || m.sticker_id.is_some()
        || m.gif_url.is_some()
        || m.media_id.is_some()
        || m.post_id.is_some()
        || m.forwarded
    {
        return Err("An encrypted message can't also carry readable content");
    }
    if has_file != m.file_id.is_some() {
        return Err("Attach the encrypted file");
    }
    // Apps from before group encryption seal one-to-one text straight into the envelopes.
    if m.sealed.is_none() && (is_group || !matches!(m.kind.as_str(), "text" | "sticker")) {
        return Err("Update the app to send this");
    }
    Ok(())
}

/// The message this person already sent to the chat with this key.
async fn sent_before(
    s: &AppState,
    sender: Uuid,
    conv: Uuid,
    key: Uuid,
) -> AppResult<Option<MessageView>> {
    let row = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {MSG_COLS} FROM messages WHERE sender_id = $1 AND request_key = $2 AND conversation_id = $3"
    )))
    .bind(sender)
    .bind(key)
    .bind(conv)
    .fetch_optional(&s.db)
    .await?;
    Ok(match row {
        Some(row) => to_views(s, sender, vec![row]).await?.pop(),
        None => None,
    })
}

/// Saves a message and pushes it to every member's open apps. It doesn't mark the chat as read for
/// the sender: forwarding, sharing a post or answering a story happens without looking at the chat.
pub async fn deliver(
    s: &AppState,
    sender: Uuid,
    conv: Uuid,
    m: NewMessage,
) -> AppResult<MessageView> {
    let members = members_of(s, conv, sender).await?;
    if let Some(key) = m.request_key {
        if let Some(sent) = sent_before(s, sender, conv, key).await? {
            return Ok(sent);
        }
    }
    let is_group = is_group(s, conv).await?;
    // In a one-to-one chat, a block on either side stops new messages.
    if is_blocked_chat(s, conv, sender).await? {
        return Err(AppError::Forbidden("You can't message this account".into()));
    }
    let body = m.body.trim().to_string();
    let (mut url, mut media_id, mut duration) = (None, None, None);
    let sealed = match &m.envelopes {
        Some(list) => {
            check_sealed_shape(&m, is_group).map_err(|e| AppError::BadRequest(e.into()))?;
            if let Some(b) = &m.sealed {
                b.check()?;
            }
            let device =
                e2ee::check_envelopes(s, sender, conv, &members, is_group, m.sender_device, list)
                    .await?;
            Some((device, list.clone()))
        }
        None if m.sealed.is_some() || m.file_id.is_some() => {
            return Err(AppError::BadRequest(
                "An encrypted message needs its sealed keys".into(),
            ))
        }
        None => {
            e2ee::refuse_readable(s, conv, &members, is_group).await?;
            None
        }
    };
    match m.kind.as_str() {
        _ if sealed.is_some() => {}
        "text" => {
            if body.is_empty() || body.chars().count() > MAX_TEXT {
                return Err(AppError::BadRequest(format!(
                    "Messages are 1 to {MAX_TEXT} characters"
                )));
            }
        }
        "sticker" if m.sticker_id.is_some() => {
            url = Some(
                crate::routes::stickers::use_sticker(s, sender, m.sticker_id.unwrap_or_default())
                    .await?,
            );
        }
        "sticker" => {
            if !is_emoji(&body) {
                return Err(AppError::BadRequest("Unknown sticker".into()));
            }
        }
        "gif" => {
            let g = m.gif_url.clone().unwrap_or_default();
            if !allowed_gif_url(&g) {
                return Err(AppError::BadRequest("That GIF can't be used".into()));
            }
            url = Some(g);
        }
        "image" | "video" | "voice" => {
            if body.chars().count() > MAX_TEXT {
                return Err(AppError::BadRequest(format!(
                    "Captions are at most {MAX_TEXT} characters"
                )));
            }
            let mid = m
                .media_id
                .ok_or_else(|| AppError::BadRequest("Attach a file".into()))?;
            let media = owned_media(s, sender, &[mid]).await?.remove(0);
            let expected = if m.kind == "voice" {
                "audio"
            } else {
                m.kind.as_str()
            };
            if media.media_type != expected {
                return Err(AppError::BadRequest(
                    "That file doesn't match the message type".into(),
                ));
            }
            if m.kind == "voice" && media.duration_ms.unwrap_or(0) > MAX_VOICE_MS {
                return Err(AppError::BadRequest(
                    "Voice messages can be at most 5 minutes".into(),
                ));
            }
            url = Some(media.url);
            media_id = Some(media.id);
            duration = media.duration_ms;
        }
        "post" => {
            let pid = m
                .post_id
                .ok_or_else(|| AppError::BadRequest("Pick a post to share".into()))?;
            content::one(s, Some(sender), pid).await?;
        }
        _ => return Err(AppError::BadRequest("Unknown message type".into())),
    }
    if let Some(rid) = m.reply_to {
        let ok: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM messages WHERE id = $1 AND conversation_id = $2 AND deleted_at IS NULL AND kind NOT IN ('system', 'call'))",
        )
        .bind(rid)
        .bind(conv)
        .fetch_one(&s.db)
        .await?;
        if !ok {
            return Err(AppError::BadRequest(
                "That message can't be replied to".into(),
            ));
        }
    }
    let id = Uuid::now_v7();
    let mut tx = s.db.begin().await?;
    if let Some(file) = m.file_id {
        // Locked until the message exists, so one file can't end up in two messages.
        url = sqlx::query_scalar(
            "SELECT url FROM sealed_files WHERE id = $1 AND owner_id = $2 AND message_id IS NULL FOR UPDATE",
        )
        .bind(file)
        .bind(sender)
        .fetch_optional(&mut *tx)
        .await?;
        if url.is_none() {
            return Err(AppError::BadRequest(
                "The file is missing. Attach it again".into(),
            ));
        }
    }
    let row = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "INSERT INTO messages (id, conversation_id, sender_id, kind, body, attachment_url, media_id, duration_ms, post_id, story_id, reply_to, encrypted, sender_device, sealed_nonce, sealed_body, request_key, forwarded) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) \
         ON CONFLICT (sender_id, request_key) WHERE request_key IS NOT NULL DO NOTHING RETURNING {MSG_COLS}"
    )))
    .bind(id)
    .bind(conv)
    .bind(sender)
    .bind(&m.kind)
    .bind(&body)
    .bind(&url)
    .bind(media_id)
    .bind(duration)
    .bind(m.post_id)
    .bind(m.story_id)
    .bind(m.reply_to)
    .bind(sealed.is_some())
    .bind(sealed.as_ref().map(|(d, _)| *d))
    .bind(m.sealed.as_ref().map(|b| &b.nonce))
    .bind(m.sealed.as_ref().map(|b| &b.ciphertext))
    .bind(m.request_key)
    .bind(m.forwarded)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        // Another try with the same key was a moment faster.
        tx.rollback().await?;
        let sent = match m.request_key {
            Some(key) => sent_before(s, sender, conv, key).await?,
            None => None,
        };
        return sent.ok_or_else(|| {
            AppError::Unavailable("That isn't working right now. Try again in a moment".into())
        });
    };
    if let Some(file) = m.file_id {
        sqlx::query("UPDATE sealed_files SET message_id = $2 WHERE id = $1")
            .bind(file)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    if let Some((_, list)) = &sealed {
        store_envelopes(&mut tx, id, list).await?;
        sqlx::query(
            "UPDATE conversations SET e2ee_since = now() WHERE id = $1 AND e2ee_since IS NULL",
        )
        .bind(conv)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("UPDATE conversations SET last_message_at = now() WHERE id = $1")
        .bind(conv)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let view = to_views(s, sender, vec![row]).await?.remove(0);
    publish_message(s, "message", &members, conv, &view).await?;
    crate::push::message(s, conv, sender);
    Ok(view)
}

/// Stores a message's key, sealed for each device.
async fn store_envelopes(
    db: &mut sqlx::PgConnection,
    message: Uuid,
    list: &[e2ee::Envelope],
) -> AppResult<()> {
    let devices: Vec<Uuid> = list.iter().map(|e| e.device_id).collect();
    let nonces: Vec<&str> = list.iter().map(|e| e.nonce.as_str()).collect();
    let cts: Vec<&str> = list.iter().map(|e| e.ciphertext.as_str()).collect();
    sqlx::query(
        "INSERT INTO message_envelopes (message_id, device_id, nonce, ciphertext) \
         SELECT $1, * FROM UNNEST($2::uuid[], $3::text[], $4::text[])",
    )
    .bind(message)
    .bind(&devices)
    .bind(&nonces)
    .bind(&cts)
    .execute(db)
    .await?;
    Ok(())
}

/// Pushes a message to every member, as a new one ("message") one that's back ("restore")
/// or one with other words ("edit").
/// Sealed messages and reactions carry only the envelopes that member's own devices can open.
/// Whoever deleted the chat since a message was sent doesn't get it again when it changes.
async fn publish_message(
    s: &AppState,
    event: &str,
    members: &[Uuid],
    conv: Uuid,
    view: &MessageView,
) -> AppResult<()> {
    let still_there: Vec<Uuid>;
    let members = if event == "message" {
        members
    } else {
        still_there = sqlx::query_scalar(
            "SELECT user_id FROM conversation_members WHERE conversation_id = $1 AND user_id = ANY($2) \
             AND (cleared_at IS NULL OR cleared_at < $3)",
        )
        .bind(conv)
        .bind(members)
        .bind(view.created_at)
        .fetch_all(&s.db)
        .await?;
        &still_there
    };
    if !view.encrypted && view.reactions.is_empty() {
        hub::publish(
            s,
            members,
            &json!({ "type": event, "conversation_id": conv, "message": view }),
        )
        .await;
        return Ok(());
    }
    let mut envelopes = if view.encrypted {
        e2ee::envelopes_by_member(s, view.id).await?
    } else {
        HashMap::new()
    };
    let mut reactions = if view.reactions.is_empty() {
        HashMap::new()
    } else {
        reactions_for(s, members, &[view.id]).await?
    };
    for member in members {
        let mut v = view.clone();
        v.envelopes = envelopes.remove(member).unwrap_or_default();
        v.reactions = reactions.remove(&(*member, view.id)).unwrap_or_default();
        hub::publish(
            s,
            &[*member],
            &json!({ "type": event, "conversation_id": conv, "message": v }),
        )
        .await;
    }
    Ok(())
}

/// Adds a call to the chat history, such as a missed video call. `body` is a small JSON
/// object the app turns into words: {"kind": "video", "status": "missed", "seconds": 0}.
/// It leaves the caller's unread messages unread: they were on the phone, not in the chat.
pub async fn call_log(s: &AppState, conv: Uuid, caller: Uuid, body: &Value) -> AppResult<()> {
    let row = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "INSERT INTO messages (id, conversation_id, sender_id, kind, body) VALUES ($1,$2,$3,'call',$4) RETURNING {MSG_COLS}"
    )))
    .bind(Uuid::now_v7())
    .bind(conv)
    .bind(caller)
    .bind(body.to_string())
    .fetch_one(&s.db)
    .await?;
    sqlx::query("UPDATE conversations SET last_message_at = now() WHERE id = $1")
        .bind(conv)
        .execute(&s.db)
        .await?;
    let members: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conv)
            .fetch_all(&s.db)
            .await?;
    let view = to_views(s, caller, vec![row]).await?.remove(0);
    publish_message(s, "message", &members, conv, &view).await
}

async fn system_message(s: &AppState, conv: Uuid, actor: Uuid, text: &str) -> AppResult<()> {
    let name: String = sqlx::query_scalar("SELECT username::text FROM users WHERE id = $1")
        .bind(actor)
        .fetch_one(&s.db)
        .await?;
    let row = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "INSERT INTO messages (id, conversation_id, sender_id, kind, body) VALUES ($1,$2,NULL,'system',$3) RETURNING {MSG_COLS}"
    )))
    .bind(Uuid::now_v7())
    .bind(conv)
    .bind(format!("@{name} {text}"))
    .fetch_one(&s.db)
    .await?;
    sqlx::query("UPDATE conversations SET last_message_at = now() WHERE id = $1")
        .bind(conv)
        .execute(&s.db)
        .await?;
    let members: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conv)
            .fetch_all(&s.db)
            .await?;
    let view = to_views(s, actor, vec![row]).await?.remove(0);
    hub::publish(
        s,
        &members,
        &json!({ "type": "message", "conversation_id": conv, "message": view }),
    )
    .await;
    Ok(())
}

async fn send(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(mut b): Json<NewMessage>,
) -> AppResult<Json<MessageView>> {
    ratelimit::check(&s, &format!("msg:{}", user.id), 600, 600).await?;
    b.request_key = once::key_in(&headers);
    Ok(Json(deliver(&s, user.id, id, b).await?))
}

/// Marks everything in the chat as read. Answers with the stretch that was new to you (`from` to
/// `to`), so the app can show where it starts.
async fn mark_read(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let mut members = members_of(&s, id, user.id).await?;
    let blocked = is_blocked_chat(&s, id, user.id).await?;
    if blocked {
        // Only your own devices, which count what you've read.
        members = vec![user.id];
    }
    let (from, to): (DateTime<Utc>, DateTime<Utc>) = sqlx::query_as(
        "UPDATE conversation_members cm SET last_read_at = now(), marked_unread = false, \
           shown_read_at = CASE WHEN $3 THEN COALESCE(cm.shown_read_at, cm.last_read_at) END \
         FROM (SELECT last_read_at FROM conversation_members WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE) old \
         WHERE cm.conversation_id = $1 AND cm.user_id = $2 RETURNING greatest(old.last_read_at, cm.cleared_at), cm.last_read_at",
    )
    .bind(id)
    .bind(user.id)
    .bind(blocked)
    .fetch_one(&s.db)
    .await?;
    hub::publish(
        &s,
        &members,
        &json!({ "type": "read", "conversation_id": id, "user_id": user.id, "at": to }),
    )
    .await;
    Ok(Json(json!({ "ok": true, "from": from, "to": to })))
}

/// Deletes the chat for you: what was sent so far is gone from your list, search and downloads,
/// and the chat comes back empty when someone writes. Others keep their copy, and can't tell:
/// `last_read_at` stays, or what you never opened would show as seen.
async fn clear(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    members_of(&s, id, user.id).await?;
    sqlx::query(
        "UPDATE conversation_members SET cleared_at = now(), marked_unread = false, pinned_at = NULL \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(id)
    .bind(user.id)
    .execute(&s.db)
    .await?;
    hub::publish(
        &s,
        &[user.id],
        &json!({ "type": "cleared", "conversation_id": id }),
    )
    .await;
    Ok(Json(json!({ "deleted": true })))
}

#[derive(Deserialize)]
struct Edit {
    #[serde(default)]
    body: String,
    sealed: Option<e2ee::SealedBody>,
    envelopes: Option<Vec<e2ee::Envelope>>,
    sender_device: Option<Uuid>,
}

/// Changes the words of a message you just sent, or the caption of a photo or video. In an
/// encrypted chat the whole message comes sealed again, for whoever is in the chat now.
async fn edit(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Edit>,
) -> AppResult<Json<MessageView>> {
    ratelimit::check(&s, &format!("msg:{}", user.id), 600, 600).await?;
    let found: Option<(Uuid, String, bool, bool)> = sqlx::query_as(
        "SELECT conversation_id, kind, encrypted, created_at > now() - make_interval(mins => $3) FROM messages \
         WHERE id = $1 AND sender_id = $2 AND deleted_at IS NULL",
    )
    .bind(id)
    .bind(user.id)
    .bind(EDIT_MINUTES)
    .fetch_optional(&s.db)
    .await?;
    let (conv, kind, was_sealed, in_time) =
        found.ok_or_else(|| AppError::NotFound("That message isn't yours or is gone".into()))?;
    if !matches!(kind.as_str(), "text" | "image" | "video") {
        return Err(AppError::BadRequest(
            "Only words can be changed. Unsend it instead".into(),
        ));
    }
    if !in_time {
        return Err(AppError::BadRequest(
            "It's too late to change that message".into(),
        ));
    }
    let members = members_of(&s, conv, user.id).await?;
    if is_blocked_chat(&s, conv, user.id).await? {
        return Err(AppError::Forbidden("You can't message this account".into()));
    }
    let is_group = is_group(&s, conv).await?;
    let body = b.body.trim().to_string();
    let device = match (&b.envelopes, &b.sealed) {
        (Some(list), Some(sealed)) => {
            if !body.is_empty() {
                return Err(AppError::BadRequest(
                    "An encrypted message can't also carry readable content".into(),
                ));
            }
            // Its file is readable, and a sealed message can't have one of those.
            if kind != "text" && !was_sealed {
                return Err(AppError::BadRequest(
                    "This was sent before the chat was encrypted, so it can't be changed".into(),
                ));
            }
            sealed.check()?;
            Some(
                e2ee::check_envelopes(&s, user.id, conv, &members, is_group, b.sender_device, list)
                    .await?,
            )
        }
        (None, None) => {
            e2ee::refuse_readable(&s, conv, &members, is_group).await?;
            if was_sealed {
                return Err(AppError::BadRequest(
                    "This message is encrypted, and the chat isn't any more, so it can't be changed"
                        .into(),
                ));
            }
            if (body.is_empty() && kind == "text") || body.chars().count() > MAX_TEXT {
                return Err(AppError::BadRequest(format!(
                    "Messages are 1 to {MAX_TEXT} characters"
                )));
            }
            None
        }
        _ => {
            return Err(AppError::BadRequest(
                "An encrypted message needs its sealed keys".into(),
            ))
        }
    };
    let mut tx = s.db.begin().await?;
    // Someone who reported it reported these words, not the ones that replace them. Also when it's
    // settled: the report can be opened again.
    sqlx::query(
        "UPDATE reports r SET evidence = jsonb_build_object('kind', m.kind, 'body', m.body), proof = 'verified' FROM messages m \
         WHERE m.id = $1 AND NOT m.encrypted AND r.target_type = 'message' AND r.target_id = m.id AND r.proof IS NULL",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    let row = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE messages SET body = $2, encrypted = $3, sender_device = $4, sealed_nonce = $5, sealed_body = $6, edited_at = now() \
         WHERE id = $1 AND deleted_at IS NULL RETURNING {MSG_COLS}"
    )))
    .bind(id)
    .bind(&body)
    .bind(device.is_some())
    .bind(device)
    .bind(b.sealed.as_ref().map(|x| &x.nonce))
    .bind(b.sealed.as_ref().map(|x| &x.ciphertext))
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::NotFound("That message isn't yours or is gone".into()))?;
    if let Some(list) = &b.envelopes {
        sqlx::query("DELETE FROM message_envelopes WHERE message_id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        store_envelopes(&mut tx, id, list).await?;
    }
    tx.commit().await?;
    let view = to_views(&s, user.id, vec![row]).await?.remove(0);
    publish_message(&s, "edit", &members, conv, &view).await?;
    Ok(Json(view))
}

#[derive(Deserialize)]
struct Quoted {
    ids: Vec<Uuid>,
}

/// Messages that others reply to. In an encrypted chat only the app can read them, so it asks for
/// the ones that aren't on screen, to show what a reply is about. Of what was sent before they
/// deleted the chat, that's only what someone has answered since.
async fn quoted(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<Quoted>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("quoted:{}", user.id), 3000, 3600).await?;
    if b.ids.len() > MAX_QUOTED {
        return Err(AppError::BadRequest(format!(
            "Ask for up to {MAX_QUOTED} at once"
        )));
    }
    let rows = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "SELECT {MSG_COLS} FROM messages m WHERE id = ANY($1) AND deleted_at IS NULL AND EXISTS \
           (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = m.conversation_id AND cm.user_id = $2 \
              AND (cm.cleared_at IS NULL OR m.created_at > cm.cleared_at OR EXISTS (SELECT 1 FROM messages r \
                WHERE r.conversation_id = m.conversation_id AND r.created_at > cm.cleared_at AND r.reply_to = m.id AND r.deleted_at IS NULL)))"
    )))
    .bind(&b.ids)
    .bind(user.id)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(json!({ "items": to_views(&s, user.id, rows).await? })))
}

async fn typing(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let members: Vec<Uuid> = members_of(&s, id, user.id)
        .await?
        .into_iter()
        .filter(|m| *m != user.id)
        .collect();
    if is_blocked_chat(&s, id, user.id).await? {
        return Ok(Json(json!({ "ok": true })));
    }
    let username: String = sqlx::query_scalar("SELECT username::text FROM users WHERE id = $1")
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    hub::publish(
        &s,
        &members,
        &json!({ "type": "typing", "conversation_id": id, "user_id": user.id, "username": username }),
    )
    .await;
    Ok(Json(json!({ "ok": true })))
}

/// Takes a message off everyone's screen at once. The sender can bring it back for a moment;
/// after that `purge_unsent` erases what's left of an encrypted one.
async fn unsend(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let conv: Option<Uuid> = sqlx::query_scalar(
        "UPDATE messages SET deleted_at = now(), undo_until = now() + make_interval(secs => $3) \
         WHERE id = $1 AND sender_id = $2 AND deleted_at IS NULL RETURNING conversation_id",
    )
    .bind(id)
    .bind(user.id)
    .bind(UNDO_UNSEND_SECONDS as f64)
    .fetch_optional(&s.db)
    .await?;
    let conv =
        conv.ok_or_else(|| AppError::NotFound("That message isn't yours or is gone".into()))?;
    publish_unsend(&s, conv, id).await?;
    Ok(Json(json!({ "deleted": true })))
}

async fn publish_unsend(s: &AppState, conv: Uuid, id: Uuid) -> AppResult<()> {
    let members: Vec<Uuid> =
        sqlx::query_scalar("SELECT user_id FROM conversation_members WHERE conversation_id = $1")
            .bind(conv)
            .fetch_all(&s.db)
            .await?;
    hub::publish(
        s,
        &members,
        &json!({ "type": "unsend", "conversation_id": conv, "message_id": id }),
    )
    .await;
    Ok(())
}

/// Brings back a message you just unsent, for everyone.
async fn undo_unsend(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<MessageView>> {
    ratelimit::check(&s, &format!("restore:{}", user.id), 60, 600).await?;
    let row = sqlx::query_as::<_, MessageRow>(sqlx::AssertSqlSafe(format!(
        "UPDATE messages SET deleted_at = NULL, undo_until = NULL \
         WHERE id = $1 AND sender_id = $2 AND undo_until > now() AND EXISTS (SELECT 1 FROM conversation_members cm \
           WHERE cm.conversation_id = messages.conversation_id AND cm.user_id = $2) RETURNING {MSG_COLS}"
    )))
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("It's too late to undo that".into()))?;
    let conv = row.conversation_id;
    let members = members_of(&s, conv, user.id).await?;
    let view = to_views(&s, user.id, vec![row]).await?.remove(0);
    publish_message(&s, "restore", &members, conv, &view).await?;
    Ok(Json(view))
}

/// Erases the sealed copies and files of messages that can't be brought back any more. Runs
/// every few seconds (see housekeeping.rs).
pub async fn purge_unsent(s: &AppState) -> AppResult<()> {
    let ids: Vec<Uuid> = sqlx::query_scalar(
        "WITH due AS (UPDATE messages SET undo_until = NULL, sealed_nonce = NULL, sealed_body = NULL \
           WHERE undo_until <= now() RETURNING id), \
         keys AS (DELETE FROM message_envelopes WHERE message_id IN (SELECT id FROM due)), \
         reactions AS (DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM due)) \
         SELECT id FROM due",
    )
    .fetch_all(&s.db)
    .await?;
    for id in ids {
        super::sealed::forget(s, id).await?;
    }
    Ok(())
}

/// A moderator's decision: gone from every screen at once, for good.
pub async fn take_down(s: &AppState, id: Uuid) -> AppResult<()> {
    let conv: Option<Uuid> = sqlx::query_scalar(
        "UPDATE messages SET deleted_at = COALESCE(deleted_at, now()), undo_until = NULL, sealed_nonce = NULL, sealed_body = NULL \
         WHERE id = $1 RETURNING conversation_id",
    )
    .bind(id)
    .fetch_optional(&s.db)
    .await?;
    let Some(conv) = conv else {
        return Ok(());
    };
    sqlx::query("DELETE FROM message_envelopes WHERE message_id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    sqlx::query("DELETE FROM message_reactions WHERE message_id = $1")
        .bind(id)
        .execute(&s.db)
        .await?;
    super::sealed::forget(s, id).await?;
    publish_unsend(s, conv, id).await
}

#[derive(Deserialize)]
struct Share {
    /// "link" when the person copied the link, "dm" to send it in chats.
    #[serde(default)]
    method: String,
    #[serde(default)]
    usernames: Vec<String>,
    #[serde(default)]
    conversation_ids: Vec<Uuid>,
    #[serde(default)]
    note: String,
}

async fn share_post(
    State(s): State<AppState>,
    user: AuthUser,
    Path(post_id): Path<Uuid>,
    Json(b): Json<Share>,
) -> AppResult<Json<Value>> {
    ratelimit::check(&s, &format!("share:{}", user.id), 200, 3600).await?;
    if b.conversation_ids.len() + b.usernames.len() > MAX_SHARE {
        return Err(AppError::BadRequest(format!(
            "Send it to up to {MAX_SHARE} chats at once"
        )));
    }
    content::one(&s, Some(user.id), post_id).await?;
    let mut convs = b.conversation_ids.clone();
    for uid in reachable(&s, user.id, &b.usernames).await? {
        convs.push(dm_between(&s, user.id, uid).await?);
    }
    convs.sort();
    convs.dedup();
    if b.method != "link" && convs.is_empty() {
        return Err(AppError::BadRequest("Pick who to send it to".into()));
    }
    // Before anything is sent, or some chats would have it and others not.
    for c in &convs {
        let members = members_of(&s, *c, user.id).await?;
        e2ee::refuse_readable(&s, *c, &members, is_group(&s, *c).await?).await?;
    }
    for c in &convs {
        deliver(
            &s,
            user.id,
            *c,
            NewMessage {
                kind: "post".into(),
                post_id: Some(post_id),
                ..Default::default()
            },
        )
        .await?;
        if !b.note.trim().is_empty() {
            deliver(
                &s,
                user.id,
                *c,
                NewMessage {
                    kind: "text".into(),
                    body: b.note.clone(),
                    ..Default::default()
                },
            )
            .await?;
        }
    }
    let count: i32 = sqlx::query_scalar(
        "UPDATE posts SET share_count = share_count + 1 WHERE id = $1 RETURNING share_count",
    )
    .bind(post_id)
    .fetch_one(&s.db)
    .await?;
    // The chats it went to, so the app can send an encrypted note there itself.
    Ok(Json(
        json!({ "share_count": count, "sent_to": convs.len(), "conversation_ids": convs }),
    ))
}

/// Browsers can't send headers when opening a WebSocket, and URLs end up in logs, so the
/// app swaps its login token for a one-time ticket that works for 60 seconds.
async fn ws_ticket(State(s): State<AppState>, user: AuthUser) -> AppResult<Json<Value>> {
    let ticket = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let mut r = s.redis.clone();
    let _: () = redis::AsyncCommands::set_ex(
        &mut r,
        format!("wsticket:{ticket}"),
        format!("{}:{}", user.id, user.sid),
        60,
    )
    .await?;
    Ok(Json(json!({ "ticket": ticket })))
}

#[derive(Deserialize)]
struct WsQuery {
    ticket: String,
    /// The tab, as calls know it, so its group call notices when the tab goes away.
    client: Option<String>,
}

/// Live events: new messages, read receipts, typing and unsends.
async fn ws(
    State(s): State<AppState>,
    Query(q): Query<WsQuery>,
    upgrade: WebSocketUpgrade,
) -> AppResult<Response> {
    let mut r = s.redis.clone();
    let val: Option<String> = redis::cmd("GETDEL")
        .arg(format!("wsticket:{}", q.ticket))
        .query_async(&mut r)
        .await?;
    let (uid, sid) = val
        .as_deref()
        .and_then(|v| v.split_once(':'))
        .and_then(|(u, s)| Some((u.parse::<Uuid>().ok()?, s.parse::<Uuid>().ok()?)))
        .ok_or(AppError::Unauthorized)?;
    if !session_live(&s, uid, sid).await? {
        return Err(AppError::Unauthorized);
    }
    let client = q.client.filter(|c| calls::valid_client(c));
    // Apps only listen here; everything they send goes through the normal routes. The usual
    // buffer of 128 KB for each connection would add up to gigabytes with many people online.
    Ok(upgrade
        .read_buffer_size(4096)
        .max_message_size(4096)
        .on_upgrade(move |socket| run_socket(s, uid, sid, client, socket)))
}

/// Whether the login session behind a socket still counts. A database problem doesn't end it.
async fn still_signed_in(s: &AppState, user: Uuid, sid: Uuid) -> bool {
    session_live(s, user, sid).await.unwrap_or(true)
}

async fn session_live(s: &AppState, user: Uuid, sid: Uuid) -> AppResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id \
         WHERE s.id = $1 AND s.user_id = $2 AND s.revoked_at IS NULL AND u.status = 'active')",
    )
    .bind(sid)
    .bind(user)
    .fetch_one(&s.db)
    .await?)
}

async fn run_socket(s: AppState, user: Uuid, sid: Uuid, client: Option<String>, socket: WebSocket) {
    let (conn, mut rx) = s.hub.register(user, sid).await;
    let (mut sink, mut stream) = socket.split();
    let _ = sink
        .send(WsMessage::Text(
            json!({ "type": "hello" }).to_string().into(),
        ))
        .await;
    let mut ping = tokio::time::interval(std::time::Duration::from_secs(25));
    // Signing out closes the socket right away (hub::close). This is the backstop for when
    // that message gets lost.
    let mut recheck = tokio::time::interval(std::time::Duration::from_secs(300));
    recheck.tick().await;
    loop {
        tokio::select! {
            out = rx.recv() => match out {
                Some(text) => if sink.send(WsMessage::Text(text.into())).await.is_err() { break },
                None => break,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
            _ = ping.tick() => if sink.send(WsMessage::Ping(Vec::new().into())).await.is_err() { break },
            _ = recheck.tick() => if !still_signed_in(&s, user, sid).await { break },
        }
    }
    s.hub.unregister(user, conn).await;
    if let Some(client) = client {
        group_calls::connection_lost(s, user, client);
    }
}

#[derive(Deserialize)]
struct StoryReply {
    #[serde(default)]
    body: String,
    /// An emoji reaction instead of words.
    reaction: Option<String>,
    /// An encrypted reply, as in POST /conversations/{id}/messages (kind text or sticker).
    message: Option<NewMessage>,
}

/// Replies to (or reacts to) someone's live story in your one-to-one chat with them.
async fn reply_to_story(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(b): Json<StoryReply>,
) -> AppResult<Json<MessageView>> {
    ratelimit::check(&s, &format!("storyreply:{}", user.id), 200, 3600).await?;
    let author: Uuid = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT st.author_id FROM stories st WHERE st.id = $1 AND st.status = 'active' AND st.expires_at > now() \
           AND can_see($2, st.author_id) AND {}",
        meant_for("st", "$2")
    )))
    .bind(id)
    .bind(user.id)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("That story is gone".into()))?;
    if author == user.id {
        return Err(AppError::BadRequest(
            "You can't reply to your own story".into(),
        ));
    }
    // The same rules as writing to them from Messages.
    let author_name: String = sqlx::query_scalar("SELECT username::text FROM users WHERE id = $1")
        .bind(author)
        .fetch_one(&s.db)
        .await?;
    reachable(&s, user.id, &[author_name]).await?;
    let sealed = b.message.filter(|m| m.envelopes.is_some());
    let msg = match b.reaction.as_deref() {
        _ if sealed.is_some() => NewMessage {
            story_id: Some(id),
            reply_to: None,
            ..sealed.unwrap_or_default()
        },
        Some(r) if is_emoji(r) => NewMessage {
            kind: "sticker".into(),
            body: r.into(),
            story_id: Some(id),
            ..Default::default()
        },
        Some(_) => return Err(AppError::BadRequest("Unknown reaction".into())),
        None => NewMessage {
            kind: "text".into(),
            body: b.body,
            story_id: Some(id),
            ..Default::default()
        },
    };
    let conv = dm_between(&s, user.id, author).await?;
    let msg = NewMessage {
        request_key: once::key_in(&headers),
        ..msg
    };
    Ok(Json(deliver(&s, user.id, conv, msg).await?))
}

/// Either a readable `emoji`, or one sealed for everyone's devices as a message key is.
#[derive(Deserialize)]
struct Reaction {
    #[serde(default)]
    emoji: String,
    sender_device: Option<Uuid>,
    envelopes: Option<Vec<e2ee::Envelope>>,
}

/// Finds the chat a live, non-system message belongs to, checking the user is in it.
async fn reactable(s: &AppState, user: Uuid, message: Uuid) -> AppResult<(Uuid, Vec<Uuid>)> {
    let conv: Option<Uuid> = sqlx::query_scalar(
        "SELECT conversation_id FROM messages WHERE id = $1 AND deleted_at IS NULL AND kind NOT IN ('system', 'call')",
    )
    .bind(message)
    .fetch_optional(&s.db)
    .await?;
    let conv = conv.ok_or_else(|| AppError::NotFound("That message is gone".into()))?;
    let members = members_of(s, conv, user)
        .await
        .map_err(|_| AppError::NotFound("That message is gone".into()))?;
    Ok((conv, members))
}

/// Tells everyone in the chat, and returns the list as `user` sees it.
async fn publish_reactions(
    s: &AppState,
    user: Uuid,
    conv: Uuid,
    members: &[Uuid],
    message: Uuid,
) -> AppResult<Vec<Value>> {
    let mut lists = reactions_for(s, members, &[message]).await?;
    let mut mine = vec![];
    for member in members {
        let list = lists.remove(&(*member, message)).unwrap_or_default();
        hub::publish(
            s,
            &[*member],
            &json!({ "type": "reaction", "conversation_id": conv, "message_id": message, "reactions": list }),
        )
        .await;
        if *member == user {
            mine = list;
        }
    }
    Ok(mine)
}

/// Sets your reaction on a message, replacing any earlier one.
async fn react_to_message(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<Reaction>,
) -> AppResult<Json<Value>> {
    if b.envelopes.is_some() && !b.emoji.is_empty() {
        return Err(AppError::BadRequest(
            "An encrypted message can't also carry readable content".into(),
        ));
    }
    if b.envelopes.is_none() && !is_emoji(&b.emoji) {
        return Err(AppError::BadRequest("That reaction isn't available".into()));
    }
    ratelimit::check(&s, &format!("react:{}", user.id), 300, 600).await?;
    let (conv, members) = reactable(&s, user.id, id).await?;
    if is_blocked_chat(&s, conv, user.id).await? {
        return Err(AppError::Forbidden("You can't message this account".into()));
    }
    let is_group = is_group(&s, conv).await?;
    let device = match &b.envelopes {
        Some(list) => Some(
            e2ee::check_envelopes(&s, user.id, conv, &members, is_group, b.sender_device, list)
                .await?,
        ),
        None => {
            e2ee::refuse_readable(&s, conv, &members, is_group).await?;
            None
        }
    };
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "INSERT INTO message_reactions (message_id, user_id, emoji, sender_device, sealed_in) VALUES ($1, $2, $3, $4, $5) \
         ON CONFLICT (message_id, user_id) DO UPDATE SET emoji = EXCLUDED.emoji, \
         sender_device = EXCLUDED.sender_device, sealed_in = EXCLUDED.sealed_in, created_at = now()",
    )
    .bind(id)
    .bind(user.id)
    .bind(device.is_none().then_some(&b.emoji))
    .bind(device)
    .bind(device.map(|_| conv))
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM reaction_envelopes WHERE message_id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    if let Some(list) = &b.envelopes {
        let devices: Vec<Uuid> = list.iter().map(|e| e.device_id).collect();
        let nonces: Vec<&str> = list.iter().map(|e| e.nonce.as_str()).collect();
        let cts: Vec<&str> = list.iter().map(|e| e.ciphertext.as_str()).collect();
        sqlx::query(
            "INSERT INTO reaction_envelopes (message_id, user_id, device_id, nonce, ciphertext) \
             SELECT $1, $2, * FROM UNNEST($3::uuid[], $4::text[], $5::text[])",
        )
        .bind(id)
        .bind(user.id)
        .bind(&devices)
        .bind(&nonces)
        .bind(&cts)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    let list = publish_reactions(&s, user.id, conv, &members, id).await?;
    Ok(Json(json!({ "reactions": list })))
}

async fn unreact_message(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let (conv, members) = reactable(&s, user.id, id).await?;
    sqlx::query("DELETE FROM message_reactions WHERE message_id = $1 AND user_id = $2")
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    let list = publish_reactions(&s, user.id, conv, &members, id).await?;
    Ok(Json(json!({ "reactions": list })))
}

/// One emoji (including skin tones, flags and joined sequences like 👩‍💻), nothing else.
pub fn is_emoji(e: &str) -> bool {
    let n = e.chars().count();
    (1..=16).contains(&n)
        && e.chars().all(|c| {
            !c.is_ascii()
                || c == '\u{200d}'
                || c == '\u{fe0f}'
                || matches!(c, '#' | '*' | '0'..='9')
        })
        && e.chars()
            .any(|c| (c as u32) >= 0x2100 || c == '\u{a9}' || c == '\u{ae}')
        && !e.chars().any(|c| c.is_alphabetic() && (c as u32) < 0x2100)
}

#[cfg(test)]
mod emoji_tests {
    use super::{check_sealed_shape, e2ee, is_emoji, NewMessage, Uuid};

    #[test]
    fn sealed_messages_need_the_right_parts() {
        let msg = |kind: &str, sealed: bool, file: bool| NewMessage {
            kind: kind.into(),
            sealed: sealed.then(|| e2ee::SealedBody {
                nonce: String::new(),
                ciphertext: String::new(),
            }),
            file_id: file.then(Uuid::nil),
            ..Default::default()
        };
        assert!(check_sealed_shape(&msg("text", true, false), true).is_ok());
        assert!(check_sealed_shape(&msg("voice", true, true), true).is_ok());
        assert!(check_sealed_shape(&msg("image", true, false), false).is_err());
        assert!(check_sealed_shape(&msg("text", true, true), false).is_err());
        assert!(check_sealed_shape(&msg("post", true, false), true).is_ok());
        assert!(check_sealed_shape(&msg("post", false, false), false).is_err());
        assert!(check_sealed_shape(&msg("call", true, false), false).is_err());
        // The older format only works for one-to-one text.
        assert!(check_sealed_shape(&msg("text", false, false), false).is_ok());
        assert!(check_sealed_shape(&msg("text", false, false), true).is_err());
        assert!(check_sealed_shape(&msg("image", false, true), false).is_err());
        let mut leaky = msg("gif", true, false);
        leaky.gif_url = Some("/media/gifs/lol.gif".into());
        assert!(check_sealed_shape(&leaky, false).is_err());
        let mut leaky = msg("post", true, false);
        leaky.post_id = Some(Uuid::nil());
        assert!(check_sealed_shape(&leaky, false).is_err());
    }

    #[test]
    fn accepts_emoji_only() {
        for e in ["❤️", "👍🏽", "👩‍💻", "🇲🇾", "🫶", "🏳️‍🌈", "1️⃣"]
        {
            assert!(is_emoji(e), "{e}");
        }
        for e in ["", "hi", "a😀", "😀 ", "<b>", "é"] {
            assert!(!is_emoji(e), "{e}");
        }
    }
}
