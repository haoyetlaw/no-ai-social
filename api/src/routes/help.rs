//! The Help hub: searchable articles and FAQs anyone can read, signed in or not, and the
//! tools the team uses to write them and to see which answers are missing.
use axum::{
    extract::{Path, Query, State},
    routing::{get, patch, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::{AdminUser, ClientInfo},
    error::{AppError, AppResult},
    ratelimit,
    routes::admin::audit,
    state::AppState,
};

pub const CATEGORIES: &[(&str, &str)] = &[
    ("getting-started", "Getting started"),
    ("account", "Your account"),
    ("privacy", "Privacy"),
    ("posting", "Posting"),
    ("messages", "Messages"),
    ("human", "Human badges and AI rules"),
    ("safety", "Safety and reporting"),
];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/help", get(home))
        .route("/help/search", get(search))
        .route("/help/articles/{slug}", get(article))
        .route("/help/articles/{slug}/feedback", post(feedback))
        .route("/admin/help", get(admin_list).post(create))
        .route("/admin/help/insights", get(insights))
        .route("/admin/help/{id}", patch(update).delete(remove))
}

#[derive(Serialize, sqlx::FromRow)]
struct Summary {
    slug: String,
    title: String,
    summary: String,
    category: String,
}

#[derive(Serialize, sqlx::FromRow)]
struct Faq {
    slug: String,
    title: String,
    body: String,
    category: String,
}

async fn home(State(s): State<AppState>) -> AppResult<Json<Value>> {
    let articles = sqlx::query_as::<_, Summary>(
        "SELECT slug, title, summary, category FROM help_articles WHERE published ORDER BY position, title",
    )
    .fetch_all(&s.db)
    .await?;
    let faqs = sqlx::query_as::<_, Faq>(
        "SELECT slug, title, body, category FROM help_articles WHERE published AND is_faq ORDER BY position, title",
    )
    .fetch_all(&s.db)
    .await?;
    let categories: Vec<Value> = CATEGORIES
        .iter()
        .map(|(k, label)| json!({ "key": k, "label": label, "count": articles.iter().filter(|a| a.category == *k).count() }))
        .collect();
    Ok(Json(
        json!({ "categories": categories, "articles": articles, "faqs": faqs }),
    ))
}

#[derive(Deserialize)]
struct SearchQ {
    #[serde(default)]
    q: String,
    /// Set by the search box only once the person stops typing, so we log whole searches.
    #[serde(default)]
    log: bool,
}

#[derive(Serialize, sqlx::FromRow)]
struct Hit {
    slug: String,
    title: String,
    summary: String,
    category: String,
    /// A piece of the text around the words that matched, with «» marking them.
    snippet: String,
}

async fn search(
    State(s): State<AppState>,
    client: ClientInfo,
    Query(q): Query<SearchQ>,
) -> AppResult<Json<Value>> {
    let query: String = q.q.trim().chars().take(100).collect();
    if query.is_empty() {
        return Ok(Json(json!({ "items": [] })));
    }
    ratelimit::check(&s, &format!("help-search:{}", client.ip), 300, 3600).await?;
    // Full text for words ("reset password"), and similar titles for typos ("pasword").
    let hits = sqlx::query_as::<_, Hit>(
        "SELECT slug, title, summary, category, \
                ts_headline('english', body, websearch_to_tsquery('english', $1), \
                            'StartSel=«, StopSel=», MaxWords=24, MinWords=10, MaxFragments=1') AS snippet \
         FROM help_articles \
         WHERE published AND (search @@ websearch_to_tsquery('english', $1) \
                              OR word_similarity($1, title) > 0.35 OR title ILIKE '%' || $1 || '%') \
         ORDER BY ts_rank(search, websearch_to_tsquery('english', $1)) + word_similarity($1, title) DESC, position \
         LIMIT 10",
    )
    .bind(&query)
    .fetch_all(&s.db)
    .await?;
    if q.log && query.chars().count() >= 3 {
        let _ = sqlx::query("INSERT INTO help_searches (query, results) VALUES (lower($1), $2)")
            .bind(&query)
            .bind(hits.len() as i32)
            .execute(&s.db)
            .await;
    }
    Ok(Json(json!({ "items": hits })))
}

#[derive(Serialize, sqlx::FromRow)]
struct Article {
    id: Uuid,
    slug: String,
    title: String,
    summary: String,
    body: String,
    category: String,
    is_faq: bool,
    position: i32,
    published: bool,
    updated_at: DateTime<Utc>,
}

const ARTICLE_COLUMNS: &str =
    "id, slug, title, summary, body, category, is_faq, position, published, updated_at";

async fn article(State(s): State<AppState>, Path(slug): Path<String>) -> AppResult<Json<Value>> {
    let a = sqlx::query_as::<_, Article>(sqlx::AssertSqlSafe(format!(
        "UPDATE help_articles SET views = views + 1 WHERE slug = $1 AND published RETURNING {ARTICLE_COLUMNS}"
    )))
    .bind(&slug)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("We couldn't find that help article".into()))?;
    let related = sqlx::query_as::<_, Summary>(
        "SELECT slug, title, summary, category FROM help_articles \
         WHERE published AND category = $1 AND slug <> $2 ORDER BY position LIMIT 4",
    )
    .bind(&a.category)
    .bind(&slug)
    .fetch_all(&s.db)
    .await?;
    let label = CATEGORIES
        .iter()
        .find(|(k, _)| *k == a.category)
        .map(|(_, l)| *l)
        .unwrap_or("");
    Ok(Json(
        json!({ "article": a, "category_label": label, "related": related }),
    ))
}

#[derive(Deserialize)]
struct Vote {
    helpful: bool,
}

async fn feedback(
    State(s): State<AppState>,
    client: ClientInfo,
    Path(slug): Path<String>,
    Json(v): Json<Vote>,
) -> AppResult<Json<Value>> {
    // One vote per article per address a day is plenty to see what works.
    ratelimit::check(&s, &format!("help-vote:{}:{slug}", client.ip), 1, 86400).await?;
    let col = if v.helpful {
        "helpful_yes"
    } else {
        "helpful_no"
    };
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "UPDATE help_articles SET {col} = {col} + 1 WHERE slug = $1 AND published"
    )))
    .bind(&slug)
    .execute(&s.db)
    .await?;
    Ok(Json(json!({ "ok": true })))
}

// ---------------------------------------------------------------- the team

#[derive(Serialize, sqlx::FromRow)]
struct AdminArticle {
    #[sqlx(flatten)]
    #[serde(flatten)]
    a: Article,
    views: i32,
    helpful_yes: i32,
    helpful_no: i32,
}

async fn admin_list(
    State(s): State<AppState>,
    _a: AdminUser,
) -> AppResult<Json<Vec<AdminArticle>>> {
    let rows = sqlx::query_as::<_, AdminArticle>(sqlx::AssertSqlSafe(format!(
        "SELECT {ARTICLE_COLUMNS}, views, helpful_yes, helpful_no FROM help_articles ORDER BY position, title"
    )))
    .fetch_all(&s.db)
    .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct Edit {
    slug: Option<String>,
    title: Option<String>,
    summary: Option<String>,
    body: Option<String>,
    category: Option<String>,
    is_faq: Option<bool>,
    position: Option<i32>,
    published: Option<bool>,
}

/// "How do I reset my password?" becomes "how-do-i-reset-my-password".
pub fn slugify(s: &str) -> String {
    let mut out = String::new();
    for c in s.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-');
    out.chars()
        .take(80)
        .collect::<String>()
        .trim_end_matches('-')
        .to_string()
}

fn check(e: &Edit) -> AppResult<()> {
    if let Some(t) = &e.title {
        if t.trim().chars().count() < 3 || t.chars().count() > 140 {
            return Err(AppError::BadRequest(
                "Titles are 3 to 140 characters".into(),
            ));
        }
    }
    if let Some(b) = &e.body {
        if b.trim().is_empty() || b.chars().count() > 20000 {
            return Err(AppError::BadRequest(
                "Write the article (up to 20,000 characters)".into(),
            ));
        }
    }
    if let Some(sm) = &e.summary {
        if sm.chars().count() > 300 {
            return Err(AppError::BadRequest(
                "Keep the summary under 300 characters".into(),
            ));
        }
    }
    if let Some(c) = &e.category {
        if !CATEGORIES.iter().any(|(k, _)| k == c) {
            return Err(AppError::BadRequest("Pick a section".into()));
        }
    }
    if let Some(sl) = &e.slug {
        if slugify(sl) != *sl || sl.is_empty() {
            return Err(AppError::BadRequest(
                "Links use lowercase letters, numbers and dashes".into(),
            ));
        }
    }
    Ok(())
}

async fn create(
    State(s): State<AppState>,
    a: AdminUser,
    Json(e): Json<Edit>,
) -> AppResult<Json<Article>> {
    check(&e)?;
    let title = e
        .title
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| AppError::BadRequest("Give the article a title".into()))?;
    let body = e
        .body
        .as_deref()
        .map(str::trim)
        .ok_or_else(|| AppError::BadRequest("Write the article".into()))?;
    let category = e
        .category
        .clone()
        .ok_or_else(|| AppError::BadRequest("Pick a section".into()))?;
    let slug = e.slug.clone().unwrap_or_else(|| slugify(title));
    if slug.is_empty() {
        return Err(AppError::BadRequest(
            "Give the article a title with some letters in it".into(),
        ));
    }
    let id = Uuid::now_v7();
    let row = sqlx::query_as::<_, Article>(sqlx::AssertSqlSafe(format!(
        "INSERT INTO help_articles (id, slug, title, summary, body, category, is_faq, position, published) \
         VALUES ($1,$2,$3,$4,$5,$6,$7, coalesce($8, (SELECT coalesce(max(position), 0) + 1 FROM help_articles)), $9) \
         RETURNING {ARTICLE_COLUMNS}"
    )))
    .bind(id)
    .bind(&slug)
    .bind(title)
    .bind(e.summary.as_deref().unwrap_or("").trim())
    .bind(body)
    .bind(&category)
    .bind(e.is_faq.unwrap_or(false))
    .bind(e.position)
    .bind(e.published.unwrap_or(true))
    .fetch_one(&s.db)
    .await
    .map_err(|err| match &err {
        sqlx::Error::Database(d) if d.code().as_deref() == Some("23505") => {
            AppError::Conflict("Another article already uses that link".into())
        }
        _ => err.into(),
    })?;
    audit(&s, a.0.id, "help_create", "help", id, &slug).await?;
    Ok(Json(row))
}

async fn update(
    State(s): State<AppState>,
    a: AdminUser,
    Path(id): Path<Uuid>,
    Json(e): Json<Edit>,
) -> AppResult<Json<Article>> {
    check(&e)?;
    let row = sqlx::query_as::<_, Article>(sqlx::AssertSqlSafe(format!(
        "UPDATE help_articles SET slug = coalesce($2, slug), title = coalesce($3, title), \
                summary = coalesce($4, summary), body = coalesce($5, body), category = coalesce($6, category), \
                is_faq = coalesce($7, is_faq), position = coalesce($8, position), \
                published = coalesce($9, published), updated_at = now() \
         WHERE id = $1 RETURNING {ARTICLE_COLUMNS}"
    )))
    .bind(id)
    .bind(&e.slug)
    .bind(e.title.as_deref().map(str::trim))
    .bind(e.summary.as_deref().map(str::trim))
    .bind(e.body.as_deref().map(str::trim))
    .bind(&e.category)
    .bind(e.is_faq)
    .bind(e.position)
    .bind(e.published)
    .fetch_optional(&s.db)
    .await
    .map_err(|err| match &err {
        sqlx::Error::Database(d) if d.code().as_deref() == Some("23505") => {
            AppError::Conflict("Another article already uses that link".into())
        }
        _ => err.into(),
    })?
    .ok_or_else(|| AppError::NotFound("That article doesn't exist".into()))?;
    audit(&s, a.0.id, "help_edit", "help", id, &row.slug).await?;
    Ok(Json(row))
}

async fn remove(
    State(s): State<AppState>,
    a: AdminUser,
    Path(id): Path<Uuid>,
) -> AppResult<Json<Value>> {
    let slug: Option<String> =
        sqlx::query_scalar("DELETE FROM help_articles WHERE id = $1 RETURNING slug")
            .bind(id)
            .fetch_optional(&s.db)
            .await?;
    let slug = slug.ok_or_else(|| AppError::NotFound("That article doesn't exist".into()))?;
    audit(&s, a.0.id, "help_delete", "help", id, &slug).await?;
    Ok(Json(json!({ "ok": true })))
}

/// What people looked for in the last 30 days, and the searches that found nothing.
async fn insights(State(s): State<AppState>, _a: AdminUser) -> AppResult<Json<Value>> {
    let top: Vec<(String, i64)> = sqlx::query_as(
        "SELECT query, count(*) FROM help_searches WHERE created_at > now() - interval '30 days' \
         GROUP BY query ORDER BY count(*) DESC, query LIMIT 15",
    )
    .fetch_all(&s.db)
    .await?;
    let missed: Vec<(String, i64)> = sqlx::query_as(
        "SELECT query, count(*) FROM help_searches WHERE results = 0 AND created_at > now() - interval '30 days' \
         GROUP BY query ORDER BY count(*) DESC, query LIMIT 15",
    )
    .fetch_all(&s.db)
    .await?;
    let pair = |v: Vec<(String, i64)>| {
        v.into_iter()
            .map(|(q, n)| json!({ "query": q, "count": n }))
            .collect::<Vec<_>>()
    };
    Ok(Json(json!({ "top": pair(top), "missed": pair(missed) })))
}

#[cfg(test)]
mod tests {
    use super::slugify;

    #[test]
    fn slugs_from_titles() {
        assert_eq!(
            slugify("How do I reset my password?"),
            "how-do-i-reset-my-password"
        );
        assert_eq!(slugify("  --Hello,  World!-- "), "hello-world");
        assert_eq!(slugify("¿Qué?"), "qu");
        assert_eq!(slugify("!!!"), "");
    }
}
