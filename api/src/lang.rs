//! The languages the app comes in, for what the server sends by itself: emails and device
//! notifications. The app translates the rest, including error messages. The English is the key to
//! the translations in lang/<code>.json; `npm run lint` in web checks that none is missing. See
//! docs/LANGUAGES.md.
use std::{collections::HashMap, sync::LazyLock};

use chrono::{DateTime, Utc};
use uuid::Uuid;

use crate::state::AppState;

pub const CODES: &[&str] = &["en", "ms"];

type Words = HashMap<String, String>;

fn words(code: &str) -> Option<&'static Words> {
    static MS: LazyLock<Words> = LazyLock::new(|| read(include_str!("lang/ms.json")));
    match code {
        "ms" => Some(&MS),
        _ => None,
    }
}

fn read(file: &str) -> Words {
    serde_json::from_str(file).expect("a language file is valid JSON")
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
        words(self.0)
            .and_then(|w| w.get(english))
            .map_or(english, String::as_str)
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
        for code in CODES.iter().filter(|c| **c != "en") {
            assert!(words(code).is_some_and(|w| !w.is_empty()), "{code}");
        }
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
