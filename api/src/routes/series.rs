//! Series: long videos that belong together, in the order to watch them. A video is in one
//! series at most. Everyone who can see the author's posts can see their series.
use axum::{
    extract::{Path, State},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{FromRow, PgConnection, Row};
use uuid::Uuid;

use crate::{
    auth::{AuthUser, MaybeUser},
    content::{self, PostView},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    ratelimit,
    state::AppState,
    words,
};

const MAX_TITLE: usize = 100;
const MAX_DESCRIPTION: usize = 500;
const MAX_SERIES: i64 = 100;
const MAX_VIDEOS: usize = 200;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/series", post(create))
        .route("/series/{id}", get(read).patch(edit).delete(remove))
        .route("/users/{username}/series", get(by_author))
        .route("/posts/{id}/series", get(of_post).post(set_for_post))
}

#[derive(Serialize, sqlx::FromRow)]
pub struct SeriesView {
    id: Uuid,
    title: String,
    description: String,
    /// How many videos the viewer can see: the author's drafts count for them alone.
    count: i64,
    /// The first video's cover.
    cover_url: Option<String>,
    updated_at: DateTime<Utc>,
}

/// Columns of a `SeriesView` from `series x`, for the viewer in `viewer` (a bind like `$1`).
fn columns(viewer: &str) -> String {
    let videos = format!(
        "FROM series_posts sp JOIN posts p ON p.id = sp.post_id \
         WHERE sp.series_id = x.id AND (p.status = 'active' OR (p.status = 'draft' AND p.author_id = {viewer})) AND {}",
        content::old_enough(viewer)
    );
    format!(
        "x.id, x.title, x.description, x.updated_at, (SELECT count(*) {videos}) AS count, \
         (SELECT m.thumb_url FROM post_media pm JOIN media m ON m.id = pm.media_id \
          WHERE pm.position = 0 AND pm.post_id = (SELECT p.id {videos} ORDER BY sp.position LIMIT 1)) AS cover_url"
    )
}

async fn view(s: &AppState, viewer: Option<Uuid>, id: Uuid) -> AppResult<SeriesView> {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {} FROM series x JOIN users u ON u.id = x.author_id WHERE x.id = $1 AND x.status = 'active' AND {}",
        columns("$2"),
        content::visible_author("$2")
    )))
    .bind(id)
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(gone)
}

/// Series whose name and description together have all the words, best fit first, with who made
/// them. Leaves out ones without a video the viewer may see, and ones by people the viewer can't see or has muted.
pub async fn search(
    s: &AppState,
    viewer: Option<Uuid>,
    term: &str,
    offset: i64,
    limit: i64,
) -> AppResult<Vec<(SeriesView, UserSummary)>> {
    let patterns: Vec<String> = term.split_whitespace().map(words::contains).collect();
    // Each word by itself, so the indexes can find it. The whole term has all of them in it.
    let has_all = (7..7 + patterns.len())
        .map(|n| format!("(x.title ILIKE ${n} OR x.description ILIKE ${n})"))
        .collect::<Vec<_>>()
        .join(" AND ");
    let sql = format!(
        "SELECT x.author_id, {} FROM series x {} \
         WHERE {has_all} AND x.status = 'active' \
           AND EXISTS (SELECT 1 FROM series_posts sp JOIN posts p ON p.id = sp.post_id WHERE sp.series_id = x.id AND p.status = 'active' AND {}) \
         ORDER BY (x.title ILIKE $2) DESC, (x.title ILIKE $3) DESC, (SELECT bool_and(x.title ILIKE w) FROM unnest($4::text[]) w) DESC, \
           author.follower_count DESC, x.updated_at DESC, x.id LIMIT $5 OFFSET $6",
        columns("$1"),
        content::each_author(
            "x.author_id",
            &format!("{} AND {}", content::visible_author("$1"), content::not_muted("$1"))
        ),
        content::old_enough("$1"),
    );
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
        .persistent(false) // planned for these very words, which may be common or rare
        .bind(viewer)
        .bind(format!("{}%", words::escape(term)))
        .bind(words::contains(term))
        .bind(patterns.clone())
        .bind(limit)
        .bind(offset);
    for p in patterns {
        query = query.bind(p);
    }
    let rows = query.fetch_all(&s.db).await?;
    let found: Vec<(Uuid, SeriesView)> = rows
        .iter()
        .map(|r| Ok((r.try_get("author_id")?, SeriesView::from_row(r)?)))
        .collect::<Result<_, sqlx::Error>>()?;
    let ids: Vec<Uuid> = found.iter().map(|(id, _)| *id).collect();
    let authors: Vec<UserSummary> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM users u WHERE u.id = ANY($1)"
    )))
    .bind(ids)
    .fetch_all(&s.db)
    .await?;
    Ok(found
        .into_iter()
        .filter_map(|(id, series)| Some((series, authors.iter().find(|a| a.id == id)?.clone())))
        .collect())
}

fn gone() -> AppError {
    AppError::NotFound("That series isn't available".into())
}

fn check_title(t: &str) -> AppResult<String> {
    let t = t.trim();
    if t.is_empty() || t.chars().count() > MAX_TITLE {
        return Err(AppError::BadRequest(format!(
            "Give your series a name of up to {MAX_TITLE} characters"
        )));
    }
    Ok(t.to_string())
}

fn check_description(d: &str) -> AppResult<String> {
    let d = d.trim();
    if d.chars().count() > MAX_DESCRIPTION {
        return Err(AppError::BadRequest(format!(
            "Descriptions of a series can be at most {MAX_DESCRIPTION} characters"
        )));
    }
    Ok(d.to_string())
}

/// Locks someone's own series, so changes to its order wait for each other.
async fn own(db: &mut PgConnection, author: Uuid, id: Uuid) -> AppResult<()> {
    sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM series WHERE id = $1 AND author_id = $2 AND status = 'active' FOR UPDATE",
    )
    .bind(id)
    .bind(author)
    .fetch_optional(db)
    .await?
    .map(|_| ())
    .ok_or_else(gone)
}

/// Adds one of the author's long videos to the end of their series, taking it out of any other.
pub async fn add(db: &mut PgConnection, author: Uuid, series: Uuid, post: Uuid) -> AppResult<()> {
    own(&mut *db, author, series).await?;
    let video: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM posts WHERE id = $1 AND author_id = $2 AND kind = 'video' AND status IN ('active', 'draft'))",
    )
    .bind(post)
    .bind(author)
    .fetch_one(&mut *db)
    .await?;
    if !video {
        return Err(AppError::BadRequest(
            "Only your own long videos can go in a series".into(),
        ));
    }
    let there: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM series_posts sp JOIN posts p ON p.id = sp.post_id \
         WHERE sp.series_id = $1 AND sp.post_id <> $2 AND p.status IN ('active', 'draft')",
    )
    .bind(series)
    .bind(post)
    .fetch_one(&mut *db)
    .await?;
    if there >= MAX_VIDEOS as i64 {
        return Err(AppError::BadRequest(format!(
            "A series can have up to {MAX_VIDEOS} videos"
        )));
    }
    // Choosing the series it's already in leaves its place alone.
    sqlx::query(
        "INSERT INTO series_posts (post_id, series_id, position) \
         SELECT $1, $2, COALESCE(max(position), 0) + 1 FROM series_posts WHERE series_id = $2 \
         ON CONFLICT (post_id) DO UPDATE SET series_id = excluded.series_id, position = excluded.position \
         WHERE series_posts.series_id <> excluded.series_id",
    )
    .bind(post)
    .bind(series)
    .execute(&mut *db)
    .await?;
    sqlx::query("UPDATE series SET updated_at = now() WHERE id = $1")
        .bind(series)
        .execute(db)
        .await?;
    Ok(())
}

#[derive(Deserialize)]
struct NewSeries {
    title: String,
    #[serde(default)]
    description: String,
}

async fn create(
    State(s): State<AppState>,
    user: AuthUser,
    Json(b): Json<NewSeries>,
) -> AppResult<Json<SeriesView>> {
    ratelimit::check(&s, &format!("series:{}", user.id), 60, 3600).await?;
    let (title, description) = (check_title(&b.title)?, check_description(&b.description)?);
    let have: i64 = sqlx::query_scalar("SELECT count(*) FROM series WHERE author_id = $1")
        .bind(user.id)
        .fetch_one(&s.db)
        .await?;
    if have >= MAX_SERIES {
        return Err(AppError::BadRequest(format!(
            "You can have up to {MAX_SERIES} series"
        )));
    }
    let id = Uuid::now_v7();
    sqlx::query("INSERT INTO series (id, author_id, title, description) VALUES ($1, $2, $3, $4)")
        .bind(id)
        .bind(user.id)
        .bind(title)
        .bind(description)
        .execute(&s.db)
        .await?;
    Ok(Json(view(&s, Some(user.id), id).await?))
}

/// The ids of a series' videos, in order. Loading them leaves out what the viewer can't see.
async fn post_ids(s: &AppState, id: Uuid) -> AppResult<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT sp.post_id FROM series_posts sp JOIN posts p ON p.id = sp.post_id \
         WHERE sp.series_id = $1 AND p.status IN ('active', 'draft') ORDER BY sp.position",
    )
    .bind(id)
    .fetch_all(&s.db)
    .await?)
}

async fn whole(s: &AppState, viewer: Option<Uuid>, id: Uuid) -> AppResult<Json<Value>> {
    let series = view(s, viewer, id).await?;
    let author: UserSummary = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {SUMMARY_COLUMNS} FROM series x JOIN users u ON u.id = x.author_id WHERE x.id = $1"
    )))
    .bind(id)
    .fetch_one(&s.db)
    .await?;
    let posts = content::hydrate(s, viewer, &post_ids(s, id).await?).await?;
    // An empty one is only there for whoever is still filling it.
    if posts.is_empty() && viewer != Some(author.id) {
        return Err(gone());
    }
    Ok(Json(
        json!({ "series": series, "author": author, "posts": posts }),
    ))
}

async fn read(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    whole(&s, v.map(|v| v.id), id).await
}

#[derive(Deserialize)]
struct EditSeries {
    title: Option<String>,
    description: Option<String>,
    /// The videos in their new order. Ones left out leave the series.
    post_ids: Option<Vec<Uuid>>,
}

async fn edit(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<EditSeries>,
) -> AppResult<Json<Value>> {
    let title = b.title.as_deref().map(check_title).transpose()?;
    let description = b
        .description
        .as_deref()
        .map(check_description)
        .transpose()?;
    let mut tx = s.db.begin().await?;
    own(&mut tx, user.id, id).await?;
    sqlx::query(
        "UPDATE series SET title = COALESCE($2, title), description = COALESCE($3, description), updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(title)
    .bind(description)
    .execute(&mut *tx)
    .await?;
    if let Some(ids) = b.post_ids {
        // Videos are added one by one (`add`), so this can only reorder and take out. A deleted
        // one keeps its place in case it's brought back.
        sqlx::query(
            "DELETE FROM series_posts sp USING posts p \
             WHERE sp.series_id = $1 AND p.id = sp.post_id AND p.status IN ('active', 'draft') AND sp.post_id <> ALL($2)",
        )
        .bind(id)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE series_posts sp SET position = o.n \
             FROM unnest($2::uuid[]) WITH ORDINALITY AS o(post_id, n) \
             WHERE sp.series_id = $1 AND sp.post_id = o.post_id",
        )
        .bind(id)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    whole(&s, Some(user.id), id).await
}

/// Deletes the series. Its videos stay.
async fn remove(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let n =
        sqlx::query("DELETE FROM series WHERE id = $1 AND author_id = $2 AND status = 'active'")
            .bind(id)
            .bind(user.id)
            .execute(&s.db)
            .await?
            .rows_affected();
    if n == 0 {
        return Err(gone());
    }
    Ok(Json(json!({ "deleted": true })))
}

/// Someone's series, last changed first.
async fn by_author(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(username): Path<String>,
) -> AppResult<Json<Vec<SeriesView>>> {
    let viewer = v.map(|v| v.id);
    let row: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT id, can_see($2, id) FROM users WHERE username = $1 AND status = 'active'",
    )
    .bind(username.trim())
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    let (author, visible) =
        row.ok_or_else(|| AppError::NotFound("That account doesn't exist".into()))?;
    if !visible {
        return Err(AppError::Forbidden("This account is private".into()));
    }
    let list: Vec<SeriesView> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {} FROM series x WHERE x.author_id = $1 AND x.status = 'active' ORDER BY x.updated_at DESC, x.id LIMIT $3",
        columns("$2")
    )))
    .bind(author)
    .bind(viewer)
    .bind(MAX_SERIES)
    .fetch_all(&s.db)
    .await?;
    Ok(Json(
        list.into_iter()
            .filter(|x| x.count > 0 || viewer == Some(author))
            .collect(),
    ))
}

/// The series a video is in, with all its parts, for the watch page. `null` when it's in none.
async fn of_post(
    State(s): State<AppState>,
    MaybeUser(v): MaybeUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Option<Value>>> {
    let viewer = v.map(|v| v.id);
    let series: Option<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT sp.series_id FROM series_posts sp JOIN series x ON x.id = sp.series_id AND x.status = 'active' JOIN posts p ON p.id = sp.post_id JOIN users u ON u.id = p.author_id \
         WHERE sp.post_id = $1 AND (p.status = 'active' OR (p.status = 'draft' AND p.author_id = $2)) AND {} AND {}",
        content::visible_author("$2"),
        content::old_enough("$2")
    )))
    .bind(id)
    .bind(viewer)
    .fetch_optional(&s.db)
    .await?;
    let Some(series) = series else {
        return Ok(Json(None));
    };
    let posts: Vec<PostView> = content::hydrate(&s, viewer, &post_ids(&s, series).await?).await?;
    Ok(Json(Some(json!({
        "series": view(&s, viewer, series).await?,
        "posts": posts,
    }))))
}

#[derive(Deserialize)]
struct SetSeries {
    /// null takes the video out of its series.
    series_id: Option<Uuid>,
}

async fn set_for_post(
    State(s): State<AppState>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(b): Json<SetSeries>,
) -> AppResult<Json<Value>> {
    if let Some(series) = b.series_id {
        let mut tx = s.db.begin().await?;
        add(&mut tx, user.id, series, id).await?;
        tx.commit().await?;
    } else {
        sqlx::query(
            "DELETE FROM series_posts sp USING series x WHERE sp.post_id = $1 AND x.id = sp.series_id AND x.author_id = $2",
        )
        .bind(id)
        .bind(user.id)
        .execute(&s.db)
        .await?;
    }
    Ok(Json(json!({ "series_id": b.series_id })))
}
