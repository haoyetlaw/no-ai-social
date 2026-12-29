//! Answers that are the same for everyone, kept in memory for a short while: which posts are
//! popular right now, and how often each tag is used. Working them out means reading a large part
//! of the database, so it's done once for everybody instead of for each person who opens Explore.
//! What each person may see is still checked for them, every time.
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, RwLock},
    time::{Duration, Instant},
};

use uuid::Uuid;

use crate::{error::AppResult, state::AppState, words};

/// Until this many posts (of one kind, or with tags) answers are made fresh each time: that's quick,
/// and a new post shows up at once.
const SMALL: usize = 2000;
/// After that, an answer is kept for this many times as long as it took, so making it never takes more
/// than about a fiftieth of one processor.
const KEEP_TIMES: u32 = 50;
const KEEP_MOST: Duration = Duration::from_secs(600);
/// After this long without anyone asking, an old answer isn't good enough to hand out.
const TOO_OLD: Duration = Duration::from_secs(900);

struct Answer<T> {
    value: Arc<T>,
    started: Instant,
    keep: Duration,
}

pub struct Kept<T> {
    answer: RwLock<Option<Answer<T>>>,
    /// Held while a new answer is being made, so only one is made at a time.
    making: Arc<tokio::sync::Mutex<()>>,
}

impl<T> Default for Kept<T> {
    fn default() -> Self {
        Kept {
            answer: RwLock::new(None),
            making: Default::default(),
        }
    }
}

/// How long an answer that took `took` to make is used.
fn keep(took: Duration, small: bool) -> Duration {
    if small {
        Duration::ZERO
    } else {
        (took * KEEP_TIMES).min(KEEP_MOST)
    }
}

impl<T: Send + Sync + 'static> Kept<T> {
    /// The current answer and how old it is, if it was started after `since` or is still kept.
    fn look(&self, since: Instant) -> Option<(Arc<T>, bool)> {
        let held = self.answer.read().unwrap_or_else(|p| p.into_inner());
        let a = held.as_ref()?;
        let age = a.started.elapsed();
        if a.started >= since || age < a.keep {
            Some((a.value.clone(), true))
        } else if !a.keep.is_zero() && age < TOO_OLD {
            Some((a.value.clone(), false))
        } else {
            None
        }
    }

    async fn make<F>(&self, making: F, small: fn(&T) -> bool) -> AppResult<Arc<T>>
    where
        F: Future<Output = AppResult<T>>,
    {
        let started = Instant::now();
        let value = Arc::new(making.await?);
        let keep = keep(started.elapsed(), small(&value));
        *self.answer.write().unwrap_or_else(|p| p.into_inner()) = Some(Answer {
            value: value.clone(),
            started,
            keep,
        });
        Ok(value)
    }

    /// The kept answer, or a new one from `f`. A `small` one isn't kept. When a slow one runs out, people still get it
    /// while the next is made in the background, so nobody waits.
    pub async fn get<F>(self: &Arc<Self>, f: F, small: fn(&T) -> bool) -> AppResult<Arc<T>>
    where
        F: Future<Output = AppResult<T>> + Send + 'static,
    {
        let asked = Instant::now();
        match self.look(asked) {
            Some((v, true)) => return Ok(v),
            Some((v, false)) => {
                if let Ok(turn) = self.making.clone().try_lock_owned() {
                    let this = self.clone();
                    tokio::spawn(async move {
                        let _turn = turn;
                        if let Err(e) = this.make(f, small).await {
                            tracing::warn!("a shared answer wasn't renewed: {e}");
                        }
                    });
                }
                return Ok(v);
            }
            None => {}
        }
        let _turn = self.making.lock().await;
        match self.look(asked) {
            // Someone else made it while we waited.
            Some((v, true)) => Ok(v),
            _ => self.make(f, small).await,
        }
    }
}

#[derive(Default)]
pub struct Shared {
    hot: Arc<Kept<HashMap<&'static str, Vec<Hot>>>>,
    tags: Arc<Kept<Tags>>,
    words: Arc<Kept<Words>>,
}

/// A popular post, with what's needed to decide who may see it.
#[derive(Clone, sqlx::FromRow)]
pub struct Hot {
    pub id: Uuid,
    pub author_id: Uuid,
    pub is_private: bool,
    pub adults_only: bool,
}

/// How many popular posts of each kind are kept: more than anyone scrolls through.
const HOT_EACH: i64 = SMALL as i64;
const HOT_KINDS: [(&str, &str); 4] = [
    ("videos", "p.kind = 'video'"),
    ("shorts", "p.kind = 'reel'"),
    ("photos", "p.kind IN ('photo', 'carousel')"),
    ("words", "p.kind = 'text'"),
];

/// Popular recent posts: engagement divided by age, like a "hot" ranking.
const HOT_SCORE: &str =
    "(p.like_count + 2 * p.comment_count + 3 * p.repost_count + 2 * p.share_count + 1) \
     / power(extract(epoch FROM now() - p.created_at)::float8 / 3600 + 2, 1.5)";

/// The most popular posts right now, best first, by kind ("videos", "shorts", "photos", "words").
pub async fn hot(s: &AppState) -> AppResult<Arc<HashMap<&'static str, Vec<Hot>>>> {
    let db = s.db.clone();
    s.shared
        .hot
        .get(async move {
            let mut all = HashMap::new();
            for (name, kind) in HOT_KINDS {
                let mut list: Vec<Hot> = vec![];
                // Older posts only come in when there aren't enough new ones.
                for since in ["now() - interval '60 days'", "'-infinity'"] {
                    list = sqlx::query_as(sqlx::AssertSqlSafe(format!(
                        "SELECT p.id, p.author_id, u.is_private, p.adults_only FROM posts p JOIN users u ON u.id = p.author_id \
                         WHERE p.status = 'active' AND u.status = 'active' AND {kind} AND p.created_at > {since} \
                         ORDER BY {HOT_SCORE} DESC, p.created_at DESC, p.id LIMIT $1"
                    )))
                    .bind(HOT_EACH)
                    .fetch_all(&db)
                    .await?;
                    if list.len() as i64 == HOT_EACH {
                        break;
                    }
                }
                all.insert(name, list);
            }
            Ok(all)
        }, |all| all.values().all(|list| list.len() < SMALL))
        .await
}

/// How often tags are used on posts by public accounts.
#[derive(Default)]
pub struct Tags {
    /// Most used first.
    all: Vec<(String, i64)>,
    by_name: HashMap<String, i64>,
    /// The most used of the last week.
    pub trending: Vec<(String, i64)>,
}

impl Tags {
    fn new(rows: Vec<(String, i64, i64)>) -> Self {
        let mut trending: Vec<(String, i64)> = rows
            .iter()
            .filter(|r| r.2 > 0)
            .map(|r| (r.0.clone(), r.2))
            .collect();
        trending.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        trending.truncate(8);
        let all: Vec<(String, i64)> = rows.into_iter().map(|r| (r.0, r.1)).collect();
        Tags {
            by_name: all.iter().cloned().collect(),
            all,
            trending,
        }
    }

    /// Every tag and how often it's used, most used first.
    pub fn all(&self) -> impl Iterator<Item = (&str, i64)> {
        self.all.iter().map(|(t, n)| (t.as_str(), *n))
    }

    pub fn count(&self, tag: &str) -> i64 {
        self.by_name.get(tag).copied().unwrap_or(0)
    }
}

pub async fn tags(s: &AppState) -> AppResult<Arc<Tags>> {
    let db = s.db.clone();
    s.shared
        .tags
        .get(async move {
            let rows: Vec<(String, i64, i64)> = sqlx::query_as(
                "SELECT lower(h.tag::text), count(*), count(*) FILTER (WHERE p.created_at > now() - interval '7 days') \
                 FROM post_hashtags h JOIN posts p ON p.id = h.post_id JOIN users u ON u.id = p.author_id \
                 WHERE p.status = 'active' AND u.status = 'active' AND NOT u.is_private AND NOT p.adults_only \
                 GROUP BY 1 ORDER BY 2 DESC, 1",
            )
            .fetch_all(&db)
            .await?;
            Ok(Tags::new(rows))
        }, |t| t.all.iter().map(|(_, n)| *n as usize).sum::<usize>() < SMALL)
        .await
}

/// The words in recent posts and names of series by public accounts, to put misspelled searches right.
#[derive(Default)]
pub struct Words {
    /// In alphabetical order, with how many texts have each.
    all: Vec<(String, i64)>,
    texts: usize,
}

impl Words {
    fn new(texts: &[String]) -> Self {
        let mut count: HashMap<String, i64> = HashMap::new();
        for text in texts {
            let mut words: Vec<String> = text
                .to_lowercase()
                .split(|c: char| !c.is_alphanumeric())
                .filter(|w| words::can_slip(w) && w.len() < 100)
                .map(str::to_string)
                .collect();
            words.sort_unstable();
            words.dedup();
            for w in words {
                *count.entry(w).or_default() += 1;
            }
        }
        let mut all: Vec<(String, i64)> = count.into_iter().collect();
        all.sort_unstable();
        Words {
            all,
            texts: texts.len(),
        }
    }

    /// Whether any word starts like this, so what was typed may just not be finished.
    pub fn has_start(&self, start: &str) -> bool {
        let at = self.all.partition_point(|(w, _)| w.as_str() < start);
        self.all.get(at).is_some_and(|(w, _)| w.starts_with(start))
    }

    /// About which part of the texts has words that start with each of these, from 0 to 1. Words too
    /// short to be counted here may be in all of them.
    pub fn share(&self, starts: &[String]) -> f64 {
        let texts = self.texts.max(1) as f64;
        let counted = starts.iter().filter(|w| words::can_slip(w));
        counted
            .map(|start| {
                let from = self.all.partition_point(|(w, _)| w < start);
                let these = self.all[from..]
                    .iter()
                    .take_while(|(w, _)| w.starts_with(start.as_str()));
                (these.map(|(_, n)| *n).sum::<i64>() as f64 / texts).min(1.0)
            })
            .product()
    }

    /// The word that was probably meant.
    pub fn closest(&self, typed: &str) -> Option<&str> {
        words::closest(typed, self.all.iter().map(|(w, n)| (w.as_str(), *n)))
    }
}

pub async fn words(s: &AppState) -> AppResult<Arc<Words>> {
    let db = s.db.clone();
    s.shared
        .words
        .get(async move {
            let texts: Vec<String> = sqlx::query_scalar(
                "(SELECT p.title || ' ' || p.caption FROM posts p JOIN users u ON u.id = p.author_id \
                  WHERE p.status = 'active' AND u.status = 'active' AND NOT u.is_private AND NOT p.adults_only \
                  ORDER BY p.created_at DESC, p.id DESC LIMIT 20000) \
                 UNION ALL (SELECT x.title FROM series x JOIN users u ON u.id = x.author_id \
                  WHERE x.status = 'active' AND u.status = 'active' AND NOT u.is_private \
                    AND EXISTS (SELECT 1 FROM series_posts sp JOIN posts p ON p.id = sp.post_id WHERE sp.series_id = x.id AND p.status = 'active' AND NOT p.adults_only) \
                  ORDER BY x.updated_at DESC LIMIT 5000)",
            )
            .fetch_all(&db)
            .await?;
            Ok(Words::new(&texts))
        }, |w| w.texts < SMALL)
        .await
}

/// Makes the first answers as the server starts, so nobody waits for them.
pub fn warm_up(s: AppState) {
    tokio::spawn(async move {
        if let Err(e) = tokio::try_join!(hot(&s), tags(&s), words(&s)) {
            tracing::warn!("couldn't prepare Explore yet: {e}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn knows_how_common_words_are() {
        let texts = [
            "morning coffee",
            "morning light",
            "mornings",
            "evening rain",
        ]
        .map(String::from);
        let share = |typed: &[&str]| {
            Words::new(&texts).share(&typed.iter().map(|w| w.to_string()).collect::<Vec<_>>())
        };
        assert_eq!(share(&["morning"]), 0.75);
        assert_eq!(share(&["morning", "coffee"]), 0.75 * 0.25);
        assert_eq!(share(&["zebra"]), 0.0);
        assert_eq!(share(&["a"]), 1.0);
    }

    #[test]
    fn small_answers_are_not_kept_and_slow_ones_not_forever() {
        assert_eq!(keep(Duration::from_millis(400), true), Duration::ZERO);
        assert_eq!(
            keep(Duration::from_millis(400), false),
            Duration::from_secs(20)
        );
        assert_eq!(keep(Duration::from_secs(60), false), KEEP_MOST);
    }

    #[tokio::test]
    async fn many_people_asking_share_one_answer() {
        static MADE: AtomicUsize = AtomicUsize::new(0);
        async fn slow() -> AppResult<usize> {
            tokio::time::sleep(Duration::from_millis(50)).await;
            Ok(MADE.fetch_add(1, Ordering::SeqCst))
        }
        let kept: Arc<Kept<usize>> = Default::default();
        let all = futures::future::join_all((0..20).map(|_| kept.get(slow(), |_| false))).await;
        assert!(all.into_iter().all(|v| *v.unwrap() == 0));
        assert_eq!(*kept.get(slow(), |_| false).await.unwrap(), 0);
        assert_eq!(MADE.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_small_answer_is_made_again() {
        let kept: Arc<Kept<u8>> = Default::default();
        assert_eq!(*kept.get(async { Ok(1) }, |_| true).await.unwrap(), 1);
        assert_eq!(*kept.get(async { Ok(2) }, |_| true).await.unwrap(), 2);
    }

    #[test]
    fn tags_are_counted() {
        let t = Tags::new(vec![
            ("art".into(), 9, 0),
            ("beach".into(), 5, 2),
            ("artist".into(), 3, 3),
        ]);
        assert_eq!(t.all().next(), Some(("art", 9)));
        assert_eq!(t.count("beach"), 5);
        assert_eq!(t.count("nothing"), 0);
        let names: Vec<&str> = t.trending.iter().map(|x| x.0.as_str()).collect();
        assert_eq!(names, ["artist", "beach"]);
    }

    #[test]
    fn misspelled_words_are_put_right() {
        let w = Words::new(&[
            "Morning coffee, more COFFEE".into(),
            "Toffee and 100 coffees".into(),
            "Coffee in 槟城".into(),
        ]);
        assert!(w.has_start("cof") && w.has_start("morning"));
        assert!(!w.has_start("cofee") && !w.has_start("zebra"));
        assert_eq!(w.closest("cofee"), Some("coffee"));
        assert_eq!(w.closest("mornign"), Some("morning"));
        assert_eq!(w.closest("zebra"), None);
    }
}
