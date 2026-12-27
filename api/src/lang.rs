//! The languages the app comes in, for what the server sends by itself: emails and device
//! notifications. The app translates the rest, including error messages. The English is the key to
//! the translations in lang/<code>.json; `npm run lint` in web checks that none is missing. See
//! docs/LANGUAGES.md.
use std::{collections::HashMap, sync::LazyLock};

use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::state::AppState;

pub const CODES: &[&str] = &["en", "ms", "id", "zh"];

/// Everything the server says in one language.
struct Texts {
    words: HashMap<String, String>,
    help: HashMap<String, Help>,
}

/// A translated help article.
pub struct Help {
    /// Which version of the English it was made from (see `help_version`).
    of: String,
    pub title: String,
    pub summary: String,
    pub body: String,
}

macro_rules! texts {
    ($code:literal) => {{
        static TEXTS: LazyLock<Texts> = LazyLock::new(|| {
            read(
                include_str!(concat!("lang/", $code, ".json")),
                include_str!(concat!("lang/help/", $code, ".md")),
            )
        });
        Some(&*TEXTS)
    }};
}

fn texts(code: &str) -> Option<&'static Texts> {
    match code {
        "ms" => texts!("ms"),
        "id" => texts!("id"),
        "zh" => texts!("zh"),
        _ => None,
    }
}

fn read(words: &str, help: &str) -> Texts {
    Texts {
        words: serde_json::from_str(words).expect("a language file is valid JSON"),
        help: help
            .split("=== ")
            .skip(1)
            .map(|article| read_help(article).expect("a help file has every line"))
            .collect(),
    }
}

/// "slug version", the title, the summary, an empty line, and the article.
fn read_help(article: &str) -> Option<(String, Help)> {
    let mut parts = article.splitn(5, '\n');
    let (slug, of) = parts.next()?.split_once(' ')?;
    let help = Help {
        of: of.trim().into(),
        title: parts.next()?.into(),
        summary: parts.next()?.into(),
        body: parts.nth(1)?.trim().into(),
    };
    Some((slug.into(), help))
}

/// Tells one version of a help article from the next.
pub fn help_version(title: &str, summary: &str, body: &str) -> String {
    Sha256::digest(format!("{title}\n{summary}\n{body}"))
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Lang(&'static str);

impl Lang {
    pub const EN: Lang = Lang("en");

    pub fn new(code: &str) -> Self {
        CODES
            .iter()
            .find(|c| **c == code)
            .map_or(Self::EN, |c| Lang(c))
    }

    /// The first language in an `Accept-Language` header that the app has. The app sends the one
    /// it's shown in.
    pub fn accepted(header: &str) -> Self {
        header
            .split(',')
            .filter_map(|tag| tag.split([';', '-']).next())
            .map(|tag| tag.trim().to_lowercase())
            .find(|tag| CODES.contains(&tag.as_str()))
            .map_or(Self::EN, |tag| Self::new(&tag))
    }

    pub fn code(self) -> &'static str {
        self.0
    }

    /// These words in this language, or in English when they aren't translated.
    pub fn tr(self, english: &'static str) -> &'static str {
        texts(self.0)
            .and_then(|t| t.words.get(english))
            .map_or(english, String::as_str)
    }

    /// A help article in this language, if there's a translation of this version of it.
    pub fn help(self, slug: &str, version: &str) -> Option<&'static Help> {
        texts(self.0)?.help.get(slug).filter(|h| h.of == version)
    }

    /// Every language but English.
    pub fn translated() -> impl Iterator<Item = Lang> {
        CODES.iter().map(|c| Lang(c)).filter(|l| *l != Self::EN)
    }

    /// `tr`, with each `{name}` filled in.
    pub fn fill(self, english: &'static str, values: &[(&str, &str)]) -> String {
        put(self.tr(english), values)
    }

    /// "5 January 2027"
    pub fn date(self, t: DateTime<Utc>) -> String {
        let month = match t.format("%-m").to_string().as_str() {
            "1" => self.tr("January"),
            "2" => self.tr("February"),
            "3" => self.tr("March"),
            "4" => self.tr("April"),
            "5" => self.tr("May"),
            "6" => self.tr("June"),
            "7" => self.tr("July"),
            "8" => self.tr("August"),
            "9" => self.tr("September"),
            "10" => self.tr("October"),
            "11" => self.tr("November"),
            _ => self.tr("December"),
        };
        self.fill(
            "{day} {month} {year}",
            &[
                ("day", &t.format("%-d").to_string()),
                ("month", month),
                ("year", &t.format("%Y").to_string()),
            ],
        )
    }
}

/// Fills in each `{name}`. What's filled in is left as it is, even with brackets in it.
pub fn put(text: &str, values: &[(&str, &str)]) -> String {
    let mut out = String::with_capacity(text.len() + 32);
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('{') {
        out.push_str(before);
        let found = after
            .split_once('}')
            .and_then(|(name, tail)| Some((values.iter().find(|(k, _)| *k == name)?.1, tail)));
        match found {
            Some((value, tail)) => {
                out.push_str(value);
                rest = tail;
            }
            None => {
                out.push('{');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// The language of someone's account: the one they chose, or else their device's.
const OF_ACCOUNT: &str = "coalesce(nullif(language, ''), device_language)";

pub async fn of(s: &AppState, user: Uuid) -> Lang {
    let code: Option<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT {OF_ACCOUNT} FROM users WHERE id = $1"
    )))
    .bind(user)
    .fetch_optional(&s.db)
    .await
    .ok()
    .flatten();
    Lang::new(&code.unwrap_or_default())
}

/// These people, grouped by the language they get notifications in.
pub async fn groups(s: &AppState, users: &[Uuid]) -> Vec<(Lang, Vec<Uuid>)> {
    let rows: Vec<(String, Vec<Uuid>)> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {OF_ACCOUNT}, array_agg(id) FROM users WHERE id = ANY($1) GROUP BY 1"
    )))
    .bind(users)
    .fetch_all(&s.db)
    .await
    .unwrap_or_default();
    rows.into_iter()
        .map(|(code, ids)| (Lang::new(&code), ids))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Lang = Lang("ms");

    #[test]
    fn every_language_has_its_words() {
        for l in Lang::translated() {
            let t = texts(l.code()).unwrap();
            assert!(!t.words.is_empty(), "{}", l.code());
            for (slug, h) in &t.help {
                let whole = [&h.of, &h.title, &h.summary, &h.body];
                assert!(whole.iter().all(|x| !x.is_empty()), "{} {slug}", l.code());
            }
        }
    }

    #[test]
    fn dates_are_written_the_way_the_language_does() {
        let day = DateTime::from_timestamp(1_798_502_400, 0).unwrap();
        assert_eq!(Lang::EN.date(day), "29 December 2026");
        assert_eq!(Lang("id").date(day), "29 Desember 2026");
        assert_eq!(Lang("zh").date(day), "2026年12月29日");
    }

    #[test]
    fn the_first_language_the_app_has_wins() {
        assert_eq!(Lang::accepted("ms"), MS);
        assert_eq!(Lang::accepted("fr-FR, ms-MY;q=0.9, en;q=0.8"), MS);
        assert_eq!(Lang::accepted("en-GB,en;q=0.9,ms;q=0.8"), Lang::EN);
        assert_eq!(Lang::accepted("fr"), Lang::EN);
        assert_eq!(Lang::accepted(""), Lang::EN);
        assert_eq!(Lang::new("xx"), Lang::EN);
    }

    #[test]
    fn dates_follow_the_language() {
        let t = "2027-01-05T10:00:00Z".parse().unwrap();
        assert_eq!(Lang::EN.date(t), "5 January 2027");
        assert_eq!(MS.date(t), "5 Januari 2027");
    }

    #[test]
    fn what_is_filled_in_stays_as_written() {
        assert_eq!(
            put("{a} and {b}, {c}", &[("a", "{b}"), ("b", "x")]),
            "{b} and x, {c}"
        );
    }
}
