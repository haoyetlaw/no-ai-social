//! Search: people, posts, tags and series. When nothing fits what was typed, it looks again for
//! what was probably meant: a misspelled word put right, a name spelled nearly the same, or posts
//! with some of the words. The answer says so, and the app tells the person.
use axum::{
    extract::{Query, State},
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    auth::MaybeUser,
    content::{self, no_spaces},
    error::{AppError, AppResult},
    models::{UserSummary, SUMMARY_COLUMNS},
    routes::{
        posts::{kind_filter, tag_list},
        series::{self, SeriesView},
        users::not_blocked,
    },
    shared,
    state::AppState,
    words,
};

/// Nobody types more than this; the rest is ignored.
const LONGEST: usize = 100;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/search/users", get(people))
        .route("/search/posts", get(posts))
        .route("/search/top", get(top_posts))
        .route("/search/tags", get(tags))
        .route("/search/series", get(in_series))
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    offset: i64,
}

fn tidy(q: &str) -> String {
    // Postgres refuses text with a zero character in it.
    let shown = q.trim().chars().filter(|c| !c.is_control());
    shown.take(LONGEST).collect()
}

/* ---------- people ---------- */

/// A search result with enough to decide whether it's the right person.
#[derive(Serialize, sqlx::FromRow)]
struct PersonResult {
    #[sqlx(flatten)]
    #[serde(flatten)]
    user: UserSummary,
    bio: String,
    followers_count: i64,
    /// "none", "pending" or "accepted": whether the viewer follows them.
    follow_status: String,
    follows_you: bool,
    /// How many people the viewer follows also follow them.
    mutual_count: i64,
    /// Their name is only spelled nearly the same as what was typed.
    #[sqlx(default)]
    similar: bool,
}

/// Which people to look for.
enum Who<'a> {
    /// Every word is somewhere in their name or username, in any order.
    Named(&'a [String]),
    /// These, whose names come close.
    Similar(&'a [Uuid]),
}

async fn people(
    State(s): State<AppState>,
    MaybeUser(viewer): MaybeUser,
    Query(q): Query<SearchQuery>,
) -> AppResult<Json<Vec<PersonResult>>> {
    let viewer = viewer.map(|v| v.id);
    let q = tidy(&q.q);
    let term = q.trim_start_matches('@').trim();
    if term.is_empty() {
        return Ok(Json(vec![]));
    }
    let typed = words::split(term);
    let mut list = find_people(&s, viewer, term, Who::Named(&typed)).await?;
    if list.is_empty() {
        let ids = similar_names(&s, &typed).await?;
        if !ids.is_empty() {
            list = find_people(&s, viewer, term, Who::Similar(&ids)).await?;
            list.iter_mut().for_each(|p| p.similar = true);
        }
    }
    Ok(Json(list))
}

async fn find_people(
    s: &AppState,
    viewer: Option<Uuid>,
    term: &str,
    who: Who<'_>,
) -> AppResult<Vec<PersonResult>> {
    // $1 the viewer, $2 what was typed, $3 the same as the start of a name, $4 ids, $5... words
    let mut patterns: Vec<String> = vec![];
    let matches = match who {
        Who::Similar(_) => "u.id = ANY($4)".to_string(),
        // One or two letters are in nearly every name, so those only find names that start with
        // them. In scripts such as Chinese, two characters can be a whole name.
        Who::Named(_) if term.is_ascii() && term.len() < 3 => {
            "(lower(u.username::text) LIKE $3 OR lower(u.display_name) LIKE $3)".into()
        }
        Who::Named(typed) => {
            // "ana diaz" is also Diaz Ana and ana_diaz. Without a word the index can find
            // ("li wu"), only what was typed as a whole is.
            if typed.len() > 1 && typed.iter().any(|w| words::indexed(w)) {
                patterns = typed.iter().map(|w| words::contains(w)).collect();
            } else {
                patterns.push(words::contains(term));
            }
            (5..5 + patterns.len())
                .map(|n| {
                    format!("(u.username::text ILIKE fold(${n}) OR fold(u.display_name) LIKE fold(${n}))")
                })
                .collect::<Vec<_>>()
                .join(" AND ")
        }
    };
    let ids: &[Uuid] = match who {
        Who::Similar(ids) => ids,
        Who::Named(_) => &[],
    };
    // Their exact username first. Then people you follow, unless what you typed is only in the
    // middle of their name. Then names that start with it, and names with a word that does. Last,
    // who has the most friends in common and followers. Friends in common take a while to count, so
    // that's only for the best matches so far.
    let sql = format!(
        "WITH found AS (SELECT u.id, u.follower_count, (u.username = $2) AS exact, \
             CASE WHEN u.username::text ILIKE fold($3) OR fold(u.display_name) LIKE fold($3) THEN 2 \
                  WHEN u.username::text ~~* ('%\\_' || fold($3)) OR u.username::text ~~* ('%.' || fold($3)) \
                    OR fold(u.display_name) LIKE '% ' || fold($3) THEN 1 ELSE 0 END AS place, \
             u.id IN (SELECT followee_id FROM follows WHERE follower_id = $1 AND status = 'accepted') AS followed \
           FROM users u WHERE u.status = 'active' AND {matches} AND {} AND $4::uuid[] IS NOT NULL), \
         best AS (SELECT * FROM found \
           ORDER BY exact DESC, (followed AND place > 0) DESC, place DESC, followed DESC, follower_count DESC, id LIMIT 30), \
         mine AS (SELECT followee_id FROM follows WHERE follower_id = $1 AND status = 'accepted' ORDER BY created_at DESC LIMIT 500) \
         SELECT * FROM (SELECT {SUMMARY_COLUMNS}, best.exact, best.place, best.followed, left(u.bio, 120) AS bio, \
           u.follower_count::bigint AS followers_count, \
           COALESCE((SELECT f.status FROM follows f WHERE f.follower_id = $1 AND f.followee_id = u.id), 'none') AS follow_status, \
           EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = u.id AND f.followee_id = $1 AND f.status = 'accepted') AS follows_you, \
           (SELECT count(*) FROM mine JOIN follows b ON b.follower_id = mine.followee_id \
              WHERE b.followee_id = u.id AND b.status = 'accepted') AS mutual_count \
         FROM best JOIN users u ON u.id = best.id) x \
         ORDER BY x.exact DESC, (x.followed AND x.place > 0) DESC, x.place DESC, x.followed DESC, \
           mutual_count DESC, followers_count DESC, x.username LIMIT 25",
        not_blocked("$1")
    );
    let mut query = sqlx::query_as::<_, PersonResult>(sqlx::AssertSqlSafe(sql))
        .persistent(false) // planned for these very letters, which may be common or rare
        .bind(viewer)
        .bind(term)
        .bind(format!("{}%", words::escape(&term.to_lowercase())))
        .bind(ids);
    for p in patterns {
        query = query.bind(p);
    }
    Ok(query.fetch_all(&s.db).await?)
}

/// People whose names are spelled nearly like the typed words, best known first.
async fn similar_names(s: &AppState, typed: &[String]) -> AppResult<Vec<Uuid>> {
    if !typed.iter().any(|w| words::can_slip(w)) {
        return Ok(vec![]);
    }
    let mut tx = s.db.begin().await?;
    // A slip changes up to four of a word's groups of three letters.
    sqlx::query("SET LOCAL pg_trgm.word_similarity_threshold = 0.35")
        .execute(&mut *tx)
        .await?;
    let near: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT u.id, fold(u.display_name), u.username::text FROM users u \
         WHERE u.status = 'active' AND (fold($1) <% fold(u.display_name) OR fold($1) <% u.username::text) \
         ORDER BY greatest(word_similarity(fold($1), fold(u.display_name)), word_similarity(fold($1), u.username::text)) DESC, \
           u.follower_count DESC, u.id LIMIT 500",
    )
    .persistent(false)
    .bind(typed.join(" "))
    .fetch_all(&mut *tx)
    .await?;
    let plain: Vec<String> = sqlx::query_scalar("SELECT fold(w) FROM unnest($1::text[]) w")
        .bind(typed)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(near
        .into_iter()
        .filter(|(_, name, username)| words::names_match(&plain, &[name, username]))
        .map(|(id, ..)| id)
        .collect())
}

/* ---------- posts ---------- */

#[derive(Deserialize)]
struct PostSearch {
    #[serde(default)]
    q: String,
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(default)]
    offset: i64,
    /// "best" (or nothing) or "new"
    sort: Option<String>,
}

/// How many of the newest matches a search ranks.
const DEPTH: i64 = 400;
/// What the index can't find is looked for in this many of the newest posts.
const NEWEST: i64 = 20_000;
const PAGE: usize = 24;

/// Searches titles and captions, filtered by type. A post fits when it has all the words, or the
/// start of them, in any order. If no post does, it looks for the search with misspelled words put
/// right ("corrected"), then for posts with at least half of it ("match" is "some").
async fn posts(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<PostSearch>,
) -> AppResult<Json<Value>> {
    let viewer = user.map(|u| u.id);
    let kind = kind_filter(q.kind.as_deref())?;
    let newest = match q.sort.as_deref() {
        None | Some("" | "best") => false,
        Some("new") => true,
        _ => return Err(AppError::BadRequest("Unknown order".into())),
    };
    let term = tidy(&q.q);
    if term.is_empty() {
        return Ok(Json(json!({ "items": [], "next_offset": null })));
    }
    let look = Look {
        s: &s,
        viewer,
        newest,
    };
    let mut ids = look.all(&term, kind).await?;
    let mut meant = Meant::Typed;
    // A tab may be empty just because the posts that fit are of another kind.
    if ids.is_empty() && (kind == ANY_KIND || look.all(&term, ANY_KIND).await?.is_empty()) {
        (ids, meant) = look.guess(&term, kind).await?;
    }
    let from = usize::try_from(q.offset).unwrap_or(0).min(ids.len());
    let to = (from + PAGE).min(ids.len());
    let posts = content::hydrate(&s, viewer, &ids[from..to]).await?;
    Ok(Json(json!({
        "items": posts,
        "next_offset": (to < ids.len()).then_some(to),
        "match": if matches!(meant, Meant::Some) { "some" } else { "all" },
        "corrected": meant.corrected(),
    })))
}

/// The best few of each kind at once, for the first page of results.
async fn top_posts(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    let viewer = user.map(|u| u.id);
    let term = tidy(&q.q);
    if term.is_empty() {
        return Ok(Json(json!({ "items": [] })));
    }
    let look = Look {
        s: &s,
        viewer,
        newest: false,
    };
    let mut ids = look.each_kind(&term).await?;
    let mut meant = Meant::Typed;
    if ids.is_empty() {
        if let Some(right) = correct(&s, &term).await? {
            ids = look.each_kind(&right).await?;
            meant = Meant::Corrected(right);
        }
    }
    if ids.is_empty() {
        ids = look.some(&term, ANY_KIND).await?;
        ids.truncate(PAGE);
        meant = Meant::Some;
    }
    let posts = content::hydrate(&s, viewer, &ids).await?;
    Ok(Json(json!({
        "items": posts,
        "match": if matches!(meant, Meant::Some) { "some" } else { "all" },
        "corrected": meant.corrected(),
    })))
}

/// What a search was taken to mean.
enum Meant {
    Typed,
    /// Nothing fits what was typed, but this does.
    Corrected(String),
    /// Not even that: posts with some of the words will have to do.
    Some,
}

impl Meant {
    fn corrected(&self) -> Option<&str> {
        match self {
            Meant::Corrected(right) => Some(right),
            _ => None,
        }
    }
}

/// Looks for posts, for one person.
struct Look<'a> {
    s: &'a AppState,
    viewer: Option<Uuid>,
    newest: bool,
}

impl Look<'_> {
    /// Posts with all of the words.
    async fn all(&self, term: &str, kind: &str) -> AppResult<Vec<Uuid>> {
        find_posts(self.s, self.viewer, term, false, kind, self.newest).await
    }

    /// Posts with at least half of the words.
    async fn some(&self, term: &str, kind: &str) -> AppResult<Vec<Uuid>> {
        find_posts(self.s, self.viewer, term, true, kind, self.newest).await
    }

    /// The best few with all of the words, of each kind.
    async fn each_kind(&self, term: &str) -> AppResult<Vec<Uuid>> {
        // What's common is found quickest kind by kind: the newest few posts of each already have
        // enough. Anything else means reading the same posts for every kind, so that's done once
        // for all of them.
        let common = if !term.contains(char::is_whitespace) {
            words::indexed(term)
        } else if term.contains(no_spaces) {
            false
        } else {
            let known = shared::words(self.s).await;
            known.map_or(true, |k| k.share(&words::split(term)) > COMMON)
        };
        if !common {
            let found = find(self.s, self.viewer, term, false, Kinds::Each, self.newest).await?;
            let of = |kinds: &'static [&'static str]| {
                let these = found.iter().filter(|(_, k)| kinds.contains(&k.as_str()));
                these.take(FEW).map(|(id, _)| *id)
            };
            let (videos, shorts) = (of(&["video"]), of(&["reel"]));
            let (photos, words) = (of(&["photo", "carousel"]), of(&["text"]));
            return Ok(videos.chain(shorts).chain(photos).chain(words).collect());
        }
        let of = |name: &'static str| async move { self.all(term, kind_filter(Some(name))?).await };
        let (a, b, c, d) = tokio::try_join!(of("videos"), of("shorts"), of("photos"), of("words"))?;
        Ok([a, b, c, d]
            .into_iter()
            .flat_map(|ids| ids.into_iter().take(FEW))
            .collect())
    }

    /// For when no post has all of the words.
    async fn guess(&self, term: &str, kind: &str) -> AppResult<(Vec<Uuid>, Meant)> {
        if let Some(right) = correct(self.s, term).await? {
            let mut ids = self.all(&right, ANY_KIND).await?;
            if !ids.is_empty() {
                if kind != ANY_KIND {
                    ids = self.all(&right, kind).await?;
                }
                return Ok((ids, Meant::Corrected(right)));
            }
        }
        Ok((self.some(term, kind).await?, Meant::Some))
    }
}

/// One more of a kind than the first page has room for, so it knows there are more.
const FEW: usize = 11;
const ANY_KIND: &str = "TRUE";
/// From this part of all posts on, looking through the newest beats reading everything that fits.
/// With a million posts both take as long at about 1 in 40.
const COMMON: f64 = 0.025;

/// The posts that fit, best first (or newest first), up to `DEPTH`.
async fn find_posts(
    s: &AppState,
    viewer: Option<Uuid>,
    term: &str,
    some: bool,
    kind: &str,
    newest: bool,
) -> AppResult<Vec<Uuid>> {
    let found = find(s, viewer, term, some, Kinds::Only(kind), newest).await?;
    Ok(found.into_iter().map(|(id, _)| id).collect())
}

enum Kinds<'a> {
    /// The ones that fit this SQL condition.
    Only(&'a str),
    /// All, with up to `DEPTH` of each.
    Each,
}

/// The posts that fit and the kind of each.
async fn find(
    s: &AppState,
    viewer: Option<Uuid>,
    term: &str,
    some: bool,
    kinds: Kinds<'_>,
    newest: bool,
) -> AppResult<Vec<(Uuid, String)>> {
    let typed = words::split(term);
    let pieces = words::pieces(&typed);
    if some && pieces.len() < 2 {
        return Ok(vec![]); // all of one word is the same as some of it
    }
    let packed = term.contains(no_spaces);
    // $1 the viewer, $2 the words for the index of words, $3 the whole term, $4 each word,
    // $5 the term without spaces, $6 how many of the words it takes, $7 the words as typed
    let phrase = "(p.title ILIKE $3 OR p.caption ILIKE $3)";
    let has = "(p.title ILIKE w OR p.caption ILIKE w)";
    // The index of words can't tell where those in Chinese begin, and the index of letters needs
    // three in a row. What neither can find is looked for in the newest posts only, instead of
    // reading every post there is.
    let (indexed, matches) = if some {
        let enough = format!("(SELECT count(*) FROM unnest($4::text[]) w WHERE {has}) >= $6");
        if packed {
            (false, enough)
        } else {
            (
                true,
                format!("{TEXT} @@ to_tsquery('simple', $2) AND {enough}"),
            )
        }
    } else if packed && term.contains(char::is_whitespace) {
        (
            false,
            format!("NOT EXISTS (SELECT 1 FROM unnest($4::text[]) w WHERE NOT {has})"),
        )
    } else if packed || typed.len() < 2 {
        (words::indexed(term), phrase.into())
    } else {
        // "night market" is also #nightmarket.
        let tag = if typed.concat().chars().count() > 5 {
            " OR p.title ILIKE $5 OR p.caption ILIKE $5"
        } else {
            ""
        };
        (
            true,
            format!("({TEXT} @@ to_tsquery('simple', $2) OR {phrase}{tag})"),
        )
    };
    let from = if indexed {
        "posts".to_string()
    } else {
        format!("(SELECT * FROM posts WHERE status = 'active' ORDER BY created_at DESC, id DESC LIMIT {NEWEST})")
    };
    let looked_for = if some || typed.len() < 2 {
        &pieces
    } else {
        &typed
    };
    // Little words are complete when they're typed: "in" isn't the start of "interesting".
    let lexemes: Vec<String> = looked_for
        .iter()
        .map(|w| format!("'{w}'{}", if w.chars().count() > 2 { ":*" } else { "" }))
        .collect();
    let patterns: Vec<String> = if some {
        pieces.iter().map(|w| words::contains(w)).collect()
    } else {
        term.split_whitespace().map(words::contains).collect()
    };
    let order = if newest {
        "x.created_at DESC, x.id DESC".to_string()
    } else {
        // How well it fits: the most words, then as typed in the title, then whole words. Among
        // equals, what people liked and talked about, where two months of age weigh as much as
        // nearly three times fewer likes.
        let fit = if some {
            "(SELECT count(*) FROM unnest($4::text[]) w WHERE x.title ILIKE w OR x.caption ILIKE w)"
        } else {
            "(x.title ILIKE $3)::int + (to_tsvector('simple', x.title || ' ' || x.caption) @@ plainto_tsquery('simple', $7))::int"
        };
        format!(
            "{fit} DESC, ln(2 + x.like_count + 2 * x.comment_count + 3 * x.repost_count) \
               - extract(epoch FROM now() - x.created_at)::float8 / 5184000 DESC, x.id DESC"
        )
    };
    let columns = "p.id, p.kind, p.title, p.caption, p.like_count, p.comment_count, p.repost_count, p.created_at, p.author_id";
    let of_kind = match kinds {
        Kinds::Only(kind) => kind,
        Kinds::Each => ANY_KIND,
    };
    let fits = format!(
        "FROM {from} p WHERE p.status = 'active' AND {of_kind} AND {} AND {matches}",
        content::old_enough("$1")
    );
    // Ranks the newest matches: a common word is in more posts than anyone looks through.
    let newest_fits = match kinds {
        Kinds::Only(_) => {
            format!("SELECT {columns} {fits} ORDER BY p.created_at DESC, p.id DESC LIMIT {DEPTH}")
        }
        Kinds::Each => format!(
            "SELECT * FROM (SELECT {columns}, row_number() OVER ( \
               PARTITION BY CASE p.kind WHEN 'carousel' THEN 'photo' ELSE p.kind END \
               ORDER BY p.created_at DESC, p.id DESC) AS nth {fits}) k WHERE nth <= {DEPTH}"
        ),
    };
    Ok(sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT x.id, x.kind FROM ({newest_fits}) x {} \
         WHERE ($2::text, $3::text, $4::text[], $5::text, $6::bigint, $7::text) IS NOT NULL \
         ORDER BY {order}",
        content::each_author(
            "x.author_id",
            &format!(
                "{} AND {}",
                content::visible_author("$1"),
                content::not_muted("$1")
            )
        ),
    )))
    // Planned for these very words: the best way to find a rare word is the worst for a common one.
    .persistent(false)
    .bind(viewer)
    .bind(lexemes.join(if some { " | " } else { " & " }))
    .bind(words::contains(term))
    .bind(patterns)
    .bind(words::contains(&typed.concat()))
    .bind(pieces.len().div_ceil(2) as i64)
    .bind(term)
    .fetch_all(&s.db)
    .await?)
}

/// What the index of words is made of.
const TEXT: &str = "to_tsvector('simple', p.title || ' ' || p.caption)";

/// The search with each word nobody uses replaced by the one that was probably meant.
async fn correct(s: &AppState, term: &str) -> AppResult<Option<String>> {
    let mut typed = words::split(term);
    if !typed.iter().any(|w| words::can_slip(w)) {
        return Ok(None);
    }
    let known = shared::words(s).await?;
    let mut changed = false;
    for w in &mut typed {
        if !words::can_slip(w) || known.has_start(w) {
            continue;
        }
        if let Some(right) = known.closest(w) {
            *w = right.to_string();
            changed = true;
        }
    }
    Ok(changed.then(|| typed.join(" ")))
}

/* ---------- tags ---------- */

const MOST_TAGS: usize = 20;

/// How a tag fits a search: 0 the same, 1 starts with it, 2 has it inside, 3 starts with one of
/// several words.
fn tag_fit(tag: &str, joined: &str, typed: &[String]) -> Option<u8> {
    if tag == joined {
        Some(0)
    } else if tag.starts_with(joined) {
        Some(1)
    } else if joined.chars().count() > 1 && tag.contains(joined) {
        Some(2)
    } else if typed.len() > 1
        && typed.iter().any(|w| {
            (w.chars().count() > 3 || w.contains(no_spaces)) && tag.starts_with(w.as_str())
        })
    {
        Some(3)
    } else {
        None
    }
}

async fn tags(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    let term = tidy(&q.q).to_lowercase();
    // Tags have no spaces: "night market" is #nightmarket.
    let joined: String = term
        .chars()
        .filter(|c| c.is_alphanumeric() || *c == '_')
        .collect();
    if joined.is_empty() {
        return Ok(Json(json!([])));
    }
    let typed = words::split(&term);
    let shared = shared::tags(&s).await?;
    // The shared counts leave out private accounts, so people with one get their own tags added.
    let own: Vec<(String, i64)> = sqlx::query_as(
        "SELECT lower(h.tag::text), count(*) FROM posts p JOIN users u ON u.id = p.author_id \
         JOIN post_hashtags h ON h.post_id = p.id \
         WHERE p.author_id = $1 AND u.is_private AND p.status = 'active' GROUP BY 1 ORDER BY 2 DESC, 1",
    )
    .bind(user.map(|u| u.id))
    .fetch_all(&s.db)
    .await?;
    let mut found: Vec<(u8, &str, i64)> = shared
        .all()
        .filter_map(|(t, n)| Some((tag_fit(t, &joined, &typed)?, t, n)))
        .collect();
    for (tag, n) in &own {
        match found.iter_mut().find(|(_, t, _)| t == tag) {
            Some(both) => both.2 += n,
            None => found.extend(tag_fit(tag, &joined, &typed).map(|fit| (fit, tag.as_str(), *n))),
        }
    }
    if found.is_empty() && words::can_slip(&joined) {
        let own = own.iter().map(|(t, n)| (t.as_str(), *n));
        found = shared
            .all()
            .chain(own)
            .filter_map(|(t, n)| Some((words::slipped(&joined, t)? as u8, t, n)))
            .collect();
    }
    found.sort_by(|a, b| (a.0, -a.2, a.1).cmp(&(b.0, -b.2, b.1)));
    found.dedup_by(|a, b| a.1 == b.1);
    found.truncate(MOST_TAGS);
    Ok(Json(tag_list(found.into_iter().map(|(_, t, n)| (t, n)))))
}

/* ---------- series ---------- */

#[derive(Serialize)]
struct SeriesResult {
    #[serde(flatten)]
    series: SeriesView,
    author: UserSummary,
}

/// Series by their name and description. Only those with a video in them.
async fn in_series(
    State(s): State<AppState>,
    MaybeUser(user): MaybeUser,
    Query(q): Query<SearchQuery>,
) -> AppResult<Json<Value>> {
    let viewer = user.map(|u| u.id);
    let term = tidy(&q.q);
    if term.is_empty() {
        return Ok(Json(json!({ "items": [], "next_offset": null })));
    }
    let offset = q.offset.clamp(0, content::LAST_OFFSET);
    let mut items = series::search(&s, viewer, &term, offset, PAGE as i64).await?;
    let mut corrected = None;
    // Past the first page, whether the words had to be put right shows in the first one.
    if items.is_empty()
        && (offset == 0 || series::search(&s, viewer, &term, 0, 1).await?.is_empty())
    {
        if let Some(right) = correct(&s, &term).await? {
            items = series::search(&s, viewer, &right, offset, PAGE as i64).await?;
            corrected = (!items.is_empty()).then_some(right);
        }
    }
    let next = (items.len() == PAGE).then_some(offset + PAGE as i64);
    let items: Vec<SeriesResult> = items
        .into_iter()
        .map(|(series, author)| SeriesResult { series, author })
        .collect();
    Ok(Json(
        json!({ "items": items, "next_offset": next, "corrected": corrected }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tags_fit_in_order() {
        let fit = |tag: &str, term: &str| {
            let typed = words::split(term);
            tag_fit(tag, &typed.concat(), &typed)
        };
        assert_eq!(fit("art", "art"), Some(0));
        assert_eq!(fit("artist", "art"), Some(1));
        assert_eq!(fit("streetart", "art"), Some(2));
        assert_eq!(fit("槟城美食", "美食"), Some(2));
        assert_eq!(fit("nightmarket", "night market"), Some(0));
        assert_eq!(fit("penanghill", "penang food"), Some(3));
        assert_eq!(fit("beach", "art"), None);
        assert_eq!(fit("beach", "h"), None);
    }
}
