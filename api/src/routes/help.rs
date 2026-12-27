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
    lang::{self, Lang},
    ratelimit,
    routes::admin::audit,
    state::AppState,
};

pub const CATEGORIES: &[&str] = &[
    "getting-started",
    "account",
    "privacy",
    "posting",
    "messages",
    "human",
    "safety",
];

fn label(l: Lang, category: &str) -> &'static str {
    match category {
        "getting-started" => l.tr("Getting started"),
        "account" => l.tr("Your account"),
        "privacy" => l.tr("Privacy"),
        "posting" => l.tr("Posting"),
        "messages" => l.tr("Messages"),
        "human" => l.tr("Human badges and AI rules"),
        "safety" => l.tr("Safety and reporting"),
        _ => "",
    }
}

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

#[derive(Serialize)]
struct Summary {
    slug: String,
    title: String,
    summary: String,
    category: String,
}

impl From<Article> for Summary {
    fn from(a: Article) -> Self {
        Self {
            slug: a.slug,
            title: a.title,
            summary: a.summary,
            category: a.category,
        }
    }
}

/// Everything people can read, in their language where it's translated.
async fn published(s: &AppState, l: Lang) -> AppResult<Vec<Article>> {
    let mut all = sqlx::query_as::<_, Article>(sqlx::AssertSqlSafe(format!(
        "SELECT {ARTICLE_COLUMNS} FROM help_articles WHERE published ORDER BY position, title"
    )))
    .fetch_all(&s.db)
    .await?;
    all.iter_mut().for_each(|a| a.translate(l));
    Ok(all)
}

async fn home(State(s): State<AppState>, client: ClientInfo) -> AppResult<Json<Value>> {
    let all = published(&s, client.lang).await?;
    let categories: Vec<Value> = CATEGORIES
        .iter()
        .map(|k| json!({ "key": k, "label": label(client.lang, k), "count": all.iter().filter(|a| a.category == *k).count() }))
        .collect();
    let faqs: Vec<Value> = all
        .iter()
        .filter(|a| a.is_faq)
        .map(
            |a| json!({ "slug": a.slug, "title": a.title, "body": a.body, "category": a.category }),
        )
        .collect();
    let articles: Vec<Summary> = all.into_iter().map(Summary::from).collect();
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
    let hits = if client.lang == Lang::EN {
        search_english(&s, &query).await?
    } else {
        let all = published(&s, client.lang).await?;
        let found = find(&all, &query);
        if found.is_empty() {
            // They may have searched in English.
            let english = search_english(&s, &query).await?;
            english
                .iter()
                .filter_map(|h| all.iter().find(|a| a.slug == h.slug))
                .map(|a| Hit::new(a, a.summary.clone()))
                .collect()
        } else {
            found
        }
    };
    if q.log && query.chars().count() >= 3 {
        let _ = sqlx::query("INSERT INTO help_searches (query, results) VALUES (lower($1), $2)")
            .bind(&query)
            .bind(hits.len() as i32)
            .execute(&s.db)
            .await;
    }
    Ok(Json(json!({ "items": hits })))
}

/// Full text for words ("reset password"), and similar titles for typos ("pasword").
async fn search_english(s: &AppState, query: &str) -> AppResult<Vec<Hit>> {
    Ok(sqlx::query_as::<_, Hit>(
        "SELECT slug, title, summary, category, \
                ts_headline('english', body, websearch_to_tsquery('english', $1), \
                            'StartSel=«, StopSel=», MaxWords=24, MinWords=10, MaxFragments=1') AS snippet \
         FROM help_articles \
         WHERE published AND (search @@ websearch_to_tsquery('english', $1) \
                              OR word_similarity($1, title) > 0.35 OR title ILIKE '%' || $1 || '%') \
         ORDER BY ts_rank(search, websearch_to_tsquery('english', $1)) + word_similarity($1, title) DESC, position \
         LIMIT 10",
    )
    .bind(query)
    .fetch_all(&s.db)
    .await?)
}

impl Hit {
    fn new(a: &Article, snippet: String) -> Self {
        Self {
            slug: a.slug.clone(),
            title: a.title.clone(),
            summary: a.summary.clone(),
            category: a.category.clone(),
            snippet,
        }
    }
}

/// What to look for in a search that isn't English: its words, or pairs of characters for Chinese,
/// which has no spaces.
fn terms(query: &str) -> Vec<String> {
    let mut out = Vec::new();
    for word in query
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
    {
        let chars: Vec<char> = word.chars().collect();
        if chars.len() > 2 && chars.iter().any(|c| ('\u{3400}'..='\u{9fff}').contains(c)) {
            out.extend(chars.windows(2).map(|w| w.iter().collect::<String>()));
        } else {
            out.push(word.to_string());
        }
    }
    // Short words like "di" are in every article.
    if out.iter().any(|t| t.len() > 3) {
        out.retain(|t| t.len() > 3);
    }
    out
}

/// Malay and Indonesian verbs lose their first letter behind a prefix: "padam" is in "memadam", and
/// "tukar" in "menukar", from the second letter on.
fn stem(term: &str) -> &str {
    if term.len() > 4 && term.starts_with(['k', 'p', 's', 't']) {
        &term[1..]
    } else {
        term
    }
}

/// Searches translated articles. There are few enough to simply look through them.
fn find(all: &[Article], query: &str) -> Vec<Hit> {
    let terms = terms(query);
    let mut hits: Vec<((usize, usize), Hit)> = Vec::new();
    for a in all {
        let (title, summary, body) = (
            a.title.to_lowercase(),
            a.summary.to_lowercase(),
            a.body.to_lowercase(),
        );
        let points = |t: &String| {
            let t = stem(t);
            3 * usize::from(title.contains(t))
                + 2 * usize::from(summary.contains(t))
                + usize::from(body.contains(t))
        };
        let found = terms.iter().filter(|t| points(t) > 0).count();
        if found > 0 && found * 2 >= terms.len() {
            let score = terms.iter().map(points).sum();
            hits.push((
                (found, score),
                Hit::new(a, snippet(&a.body, &terms, &a.summary)),
            ));
        }
    }
    hits.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    hits.into_iter().take(10).map(|(_, h)| h).collect()
}

/// The first line with one of the words in it, which «» go around.
fn snippet(body: &str, terms: &[String], otherwise: &str) -> String {
    for line in body.lines() {
        let line = line
            .trim_start_matches(['#', '-', ' '])
            .replace("**", "")
            .replace("](", " (");
        let lower = line.to_lowercase();
        // Some capitals take more bytes than their small letter, which moves everything after them.
        if lower.len() != line.len() || line.contains(" (/") {
            continue;
        }
        if let Some((at, t)) = terms
            .iter()
            .find_map(|t| Some((lower.find(t.as_str())?, t)))
        {
            let end = at + t.len();
            if let (Some(a), Some(b), Some(c)) =
                (line.get(..at), line.get(at..end), line.get(end..))
            {
                return format!("{a}«{b}»{c}");
            }
        }
    }
    otherwise.into()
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

impl Article {
    /// Puts the article in this language, if the translation is of the text as it is now.
    fn translate(&mut self, l: Lang) {
        if let Some(t) = l.help(&self.slug, &self.version()) {
            self.title = t.title.clone();
            self.summary = t.summary.clone();
            self.body = t.body.clone();
        }
    }

    /// Changes whenever the words do. Translations say which version they are of.
    fn version(&self) -> String {
        lang::help_version(&self.title, &self.summary, &self.body)
    }
}

/// Logs which articles aren't translated, or were changed since. Those show in English.
pub async fn report_untranslated(s: &AppState) {
    let Ok(all) = published(s, Lang::EN).await else {
        return;
    };
    for l in Lang::translated() {
        let missing: Vec<String> = all
            .iter()
            .filter(|a| l.help(&a.slug, &a.version()).is_none())
            .map(|a| format!("{} {}", a.slug, a.version()))
            .collect();
        if !missing.is_empty() {
            tracing::info!(
                "help articles only in English for {}: {}",
                l.code(),
                missing.join(", ")
            );
        }
    }
}

const ARTICLE_COLUMNS: &str =
    "id, slug, title, summary, body, category, is_faq, position, published, updated_at";

async fn article(
    State(s): State<AppState>,
    client: ClientInfo,
    Path(slug): Path<String>,
) -> AppResult<Json<Value>> {
    let mut a = sqlx::query_as::<_, Article>(sqlx::AssertSqlSafe(format!(
        "UPDATE help_articles SET views = views + 1 WHERE slug = $1 AND published RETURNING {ARTICLE_COLUMNS}"
    )))
    .bind(&slug)
    .fetch_optional(&s.db)
    .await?
    .ok_or_else(|| AppError::NotFound("We couldn't find that help article".into()))?;
    a.translate(client.lang);
    let mut related = published(&s, client.lang).await?;
    related.retain(|r| r.category == a.category && r.slug != slug);
    let related: Vec<Summary> = related.into_iter().take(4).map(Summary::from).collect();
    let label = label(client.lang, &a.category);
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
        if !CATEGORIES.contains(&c.as_str()) {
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
    use super::*;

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

    fn article(title: &str, body: &str) -> Article {
        Article {
            id: Uuid::nil(),
            slug: slugify(title),
            title: title.into(),
            summary: String::new(),
            body: body.into(),
            category: "account".into(),
            is_faq: false,
            position: 0,
            published: true,
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn searches_translated_articles() {
        let all = [
            article("Saya terlupa kata laluan", "- Pilih **Lupa kata laluan?**"),
            article("Memadam akaun", "Pergi ke Tetapan."),
        ];
        let hits = find(&all, "lupa kata laluan");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].snippet, "Pilih «Lupa» kata laluan?");
        assert!(find(&all, "padam akaun")[0].title.starts_with("Memadam"));
        assert!(find(&all, "resepi nasi lemak").is_empty());
    }

    #[test]
    fn searches_text_without_spaces() {
        let all = [article("如何删除我的账号？", "前往设置。")];
        assert_eq!(find(&all, "删除账号").len(), 1);
        assert!(find(&all, "上传视频").is_empty());
    }
}
