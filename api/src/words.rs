//! What people type into search, taken apart: the words in it, patterns to look for them with,
//! and the closest known word when one is misspelled.
use crate::content::no_spaces;

/// More words than this don't narrow a search down any further.
const MOST_WORDS: usize = 8;

/// The words of a search, lower-cased. A single letter beside longer words is most likely the next
/// word being typed, so it's left out.
pub fn split(term: &str) -> Vec<String> {
    let mut words: Vec<String> = vec![];
    for w in term.to_lowercase().split(|c: char| !c.is_alphanumeric()) {
        if !w.is_empty() && !words.iter().any(|x| x == w) {
            words.push(w.to_string());
        }
    }
    if words.iter().any(|w| w.chars().count() > 1) {
        words.retain(|w| w.chars().count() > 1 || w.contains(no_spaces));
    }
    words.truncate(MOST_WORDS);
    words
}

/// `text` with single spaces, and without characters nobody sees (zero-width ones, soft hyphens),
/// which would otherwise split a word without anyone noticing.
fn plain(text: &str) -> String {
    let unseen = |c: char| {
        matches!(c, '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}' | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}' | '\u{E0000}'..='\u{E007F}')
    };
    let text: String = text.chars().filter(|c| !unseen(*c)).collect();
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Whether `text` has one of `list` (lower case) in it as a word or phrase of its own: "ass" isn't in
/// "class". Where a script doesn't put spaces between words, being in there at all is enough.
pub fn has_any(text: &str, list: &[String]) -> bool {
    if list.is_empty() {
        return false;
    }
    let text = plain(&text.to_lowercase());
    // Two characters belong to one word.
    let joined = |a: Option<char>, b: Option<char>| match (a, b) {
        (Some(a), Some(b)) => {
            a.is_alphanumeric() && b.is_alphanumeric() && !no_spaces(a) && !no_spaces(b)
        }
        _ => false,
    };
    list.iter()
        .map(|w| plain(w))
        .filter(|w| !w.is_empty())
        .any(|w| {
            text.match_indices(w.as_str()).any(|(at, _)| {
                !joined(text[..at].chars().next_back(), w.chars().next())
                    && !joined(w.chars().next_back(), text[at + w.len()..].chars().next())
            })
        })
}

/// `text` as it is, for use inside a LIKE pattern.
pub fn escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// A LIKE pattern for "contains".
pub fn contains(text: &str) -> String {
    format!("%{}%", escape(text))
}

/// Whether the index of letters can find this: it needs three letters or digits in a row.
pub fn indexed(text: &str) -> bool {
    text.split(|c: char| !c.is_alphanumeric())
        .any(|w| w.chars().count() >= 3)
}

/// The pieces to look for when nothing has everything that was typed. Chinese and other text
/// without spaces is cut into pairs of characters, since nothing tells where its words begin.
/// Little words such as "di" and "the" are in every other post, so longer ones count if there are any.
pub fn pieces(words: &[String]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for w in words {
        let chars: Vec<char> = w.chars().collect();
        if chars.len() > 2 && w.contains(no_spaces) {
            out.extend(chars.windows(2).map(|p| p.iter().collect::<String>()));
        } else {
            out.push(w.clone());
        }
    }
    let telling = |w: &String| w.contains(no_spaces) || w.chars().count() > 3;
    if out.iter().any(telling) {
        out.retain(telling);
    }
    out.dedup();
    out.truncate(2 * MOST_WORDS);
    out
}

/// How many wrong letters a word of this length can have and still be recognised.
fn slips(letters: usize) -> usize {
    match letters {
        0..=3 => 0,
        4..=7 => 1,
        _ => 2,
    }
}

/// Whether a word could be misspelled: numbers and Chinese aren't, not in a way this can tell.
pub fn can_slip(word: &str) -> bool {
    slips(word.chars().count()) > 0 && word.chars().all(|c| c.is_alphabetic() && !no_spaces(c))
}

/// How many letters are missing, extra, wrong or swapped with their neighbour between two words, if
/// that's few enough for them to be the same word misspelled.
pub fn slipped(typed: &str, known: &str) -> Option<usize> {
    let (a, b): (Vec<char>, Vec<char>) = (typed.chars().collect(), known.chars().collect());
    let most = slips(a.len());
    if a.len().abs_diff(b.len()) > most {
        return None;
    }
    let mut before: Vec<usize> = vec![];
    let mut last: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut row = vec![i; b.len() + 1];
        for j in 1..=b.len() {
            let wrong = usize::from(a[i - 1] != b[j - 1]);
            row[j] = (last[j] + 1).min(row[j - 1] + 1).min(last[j - 1] + wrong);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                row[j] = row[j].min(before[j - 2] + 1);
            }
        }
        if row.iter().all(|d| *d > most) {
            return None;
        }
        before = std::mem::replace(&mut last, row);
    }
    Some(last[b.len()]).filter(|d| *d <= most)
}

/// The known word that was most likely meant: the fewest slips, then the same first letter (people
/// seldom get that one wrong), then the one used most.
pub fn closest<'a>(typed: &str, known: impl Iterator<Item = (&'a str, i64)>) -> Option<&'a str> {
    let first = typed.chars().next();
    known
        .filter_map(|(w, n)| slipped(typed, w).map(|d| ((d, w.chars().next() != first, -n, w), w)))
        .min()
        .map(|(_, w)| w)
}

/// Whether every typed word is, give or take a slip, one of a person's names, or all of them written
/// together. `names` are their display name and username.
pub fn names_match(typed: &[String], names: &[&str]) -> bool {
    let mut theirs: Vec<String> = vec![];
    for name in names {
        let parts: Vec<String> = name
            .to_lowercase()
            .split(|c: char| !c.is_alphabetic())
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .collect();
        theirs.push(parts.concat());
        theirs.extend(parts);
    }
    typed
        .iter()
        .all(|w| theirs.iter().any(|t| slipped(w, t).is_some()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(words: &[&str]) -> Vec<String> {
        words.iter().map(|w| w.to_string()).collect()
    }

    #[test]
    fn hidden_words_are_whole_words() {
        let has = |text: &str, w: &str| has_any(text, &[w.to_string()]);
        assert!(has("What an ASS!", "ass"));
        assert!(!has("First class", "ass"));
        assert!(has("class ass", "ass"));
        assert!(has("Buy followers now", "buy followers"));
        assert!(has("你是笨蛋吗", "笨蛋"));
        assert!(has("so 🤡🤡", "🤡"));
        assert!(has("#spam", "spam"));
        // Split by something nobody sees, or by more than a space.
        assert!(has("bad\u{200B}word", "badword"));
        assert!(has("bad\u{AD}word", "badword"));
        assert!(has("shut\n  up", "shut up"));
        assert!(has("that ❤ again", "❤️"));
        assert!(!has("bad word", "badword"));
        assert!(!has("fine", ""));
        assert!(!has_any("fine", &[]));
    }

    #[test]
    fn splits_what_was_typed() {
        assert_eq!(split("  Night-Market, night "), list(&["night", "market"]));
        assert_eq!(split("coffee w"), list(&["coffee"]));
        assert_eq!(split("a"), list(&["a"]));
        assert_eq!(split("茶 coffee"), list(&["茶", "coffee"]));
        assert!(split("☕!").is_empty());
    }

    #[test]
    fn escapes_patterns() {
        assert_eq!(contains("50%_\\"), "%50\\%\\_\\\\%");
    }

    #[test]
    fn knows_what_the_index_can_find() {
        assert!(indexed("c++ tips"));
        assert!(indexed("槟城美食"));
        for no in ["ai", "槟城", "li wu", "!!!!", "☕☕☕"] {
            assert!(!indexed(no), "{no}");
        }
    }

    #[test]
    fn cuts_text_without_spaces_into_pairs() {
        assert_eq!(
            pieces(&list(&["槟城美食"])),
            list(&["槟城", "城美", "美食"])
        );
        assert_eq!(
            pieces(&list(&["the", "best", "laksa", "in", "槟城"])),
            list(&["best", "laksa", "槟城"])
        );
        assert_eq!(pieces(&list(&["di", "ke"])), list(&["di", "ke"]));
    }

    #[test]
    fn counts_slips() {
        assert_eq!(slipped("coffee", "coffee"), Some(0));
        assert_eq!(slipped("cofee", "coffee"), Some(1));
        assert_eq!(slipped("jonh", "john"), Some(1));
        assert_eq!(slipped("cafe", "café"), Some(1));
        assert_eq!(slipped("photgrahpy", "photography"), Some(2));
        assert_eq!(slipped("cat", "car"), None);
        assert_eq!(slipped("coffee", "toffees"), None);
        assert_eq!(slipped("morning", "evening"), None);
    }

    #[test]
    fn picks_the_likeliest_word() {
        let known = [("toffee", 90), ("coffee", 5), ("coffees", 7)];
        assert_eq!(closest("cofffee", known.into_iter()), Some("coffee"));
        assert_eq!(closest("doffee", known.into_iter()), Some("toffee"));
        assert_eq!(closest("zebra", known.into_iter()), None);
    }

    #[test]
    fn leaves_numbers_and_chinese_alone() {
        assert!(can_slip("coffee"));
        for no in ["tea", "2024", "abc123", "槟城美食"] {
            assert!(!can_slip(no), "{no}");
        }
    }

    #[test]
    fn recognises_misspelled_names() {
        let maya = ["maya fischer", "maya_fischer27"];
        assert!(names_match(&list(&["fisher", "maya"]), &maya));
        assert!(names_match(&list(&["mayafisher"]), &maya));
        assert!(!names_match(&list(&["maya", "garcia"]), &maya));
        assert!(!names_match(
            &list(&["ito", "okafor"]),
            &["nico okafor", "nico_okafor5"]
        ));
    }
}
