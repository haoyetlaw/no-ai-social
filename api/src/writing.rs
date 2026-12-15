//! "Typed by hand": checks the keystroke log the composer records for a words post.
//!
//! Each event is `[ms since start, position, chars deleted, text inserted, pasted (0/1)]`,
//! with positions counted in Unicode code points. The server replays the log from an empty
//! box and only accepts it when it produces exactly the post's text. A post counts as typed
//! by hand when almost nothing was pasted and it wasn't written faster than a person types.
//! This raises the bar for pasting in AI text; a determined script could still fake a log.

use serde::Serialize;
use serde_json::Value;

/// Most events a log may hold (a 2,200-character post with edits fits easily).
pub const MAX_EVENTS: usize = 20_000;
/// Fastest sustained typing we accept, in milliseconds per character (25 per second).
const MIN_MS_PER_CHAR: u64 = 40;
/// One non-paste insert longer than this (autocorrect, dictation) counts as pasted.
const MAX_TYPED_CHUNK: usize = 30;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Summary {
    /// Time from the first keystroke to the last.
    pub ms: u64,
    /// Characters typed one by one.
    pub typed: u64,
    /// Characters pasted (or inserted in big chunks).
    pub pasted: u64,
    /// Deletions and other corrections.
    pub edits: u64,
    pub events: u64,
    /// Passes the typed-by-hand rule.
    pub typed_live: bool,
}

/// Replays `log` and compares it with `text`. Returns why it fails, in words a person can act on.
pub fn verify(log: &Value, text: &str) -> Result<Summary, String> {
    let events = log.as_array().ok_or("The writing record is not a list")?;
    if events.is_empty() {
        return Err("The writing record is empty".into());
    }
    if events.len() > MAX_EVENTS {
        return Err("The writing record is too long".into());
    }
    let mut doc: Vec<char> = Vec::new();
    let (mut last_t, mut typed, mut pasted, mut edits) = (0u64, 0u64, 0u64, 0u64);
    for e in events {
        let e = e.as_array().ok_or("Bad writing record")?;
        if e.len() != 5 {
            return Err("Bad writing record".into());
        }
        let t = e[0].as_u64().ok_or("Bad writing record")?;
        let pos = e[1].as_u64().ok_or("Bad writing record")? as usize;
        let del = e[2].as_u64().ok_or("Bad writing record")? as usize;
        let ins: Vec<char> = e[3].as_str().ok_or("Bad writing record")?.chars().collect();
        let paste = e[4].as_u64().ok_or("Bad writing record")? == 1;
        if t < last_t {
            return Err("The writing record goes back in time".into());
        }
        last_t = t;
        if pos > doc.len() || pos + del > doc.len() {
            return Err("The writing record doesn't add up".into());
        }
        if doc.len() - del + ins.len() > 10_000 {
            return Err("The writing record is too long".into());
        }
        if del > 0 {
            edits += 1;
        }
        if paste || ins.len() > MAX_TYPED_CHUNK {
            pasted += ins.len() as u64;
        } else {
            typed += ins.len() as u64;
        }
        doc.splice(pos..pos + del, ins);
    }
    let written: String = doc.into_iter().collect();
    if written.trim() != text.trim() {
        return Err("The writing record doesn't match the post".into());
    }
    let len = text.trim().chars().count() as u64;
    let allowed_paste = (len / 20).max(20);
    let typed_live = len > 0 && pasted <= allowed_paste && last_t >= len * MIN_MS_PER_CHAR;
    Ok(Summary {
        ms: last_t,
        typed,
        pasted,
        edits,
        events: events.len() as u64,
        typed_live,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn typed(text: &str, ms_per: u64) -> Value {
        let ev: Vec<Value> = text
            .chars()
            .enumerate()
            .map(|(i, c)| json!([i as u64 * ms_per, i, 0, c.to_string(), 0]))
            .collect();
        Value::Array(ev)
    }

    #[test]
    fn typed_text_passes() {
        let s = verify(&typed("Hello, world 👋", 150), "Hello, world 👋").unwrap();
        assert!(s.typed_live);
        assert_eq!(s.pasted, 0);
        assert_eq!(s.typed, 14);
    }

    #[test]
    fn edits_replay() {
        let log = json!([
            [0, 0, 0, "Helo", 0],
            [900, 3, 0, "l", 0],
            [1500, 0, 1, "J", 0],
            [4000, 5, 0, "!", 0]
        ]);
        let s = verify(&log, "Jello!").unwrap();
        assert_eq!(s.edits, 1);
        assert!(s.typed_live);
    }

    #[test]
    fn mismatch_fails() {
        assert!(verify(&typed("Hello", 200), "Help").is_err());
    }

    #[test]
    fn pasting_is_not_typed_live() {
        let text = "a".repeat(200);
        let log = json!([[0, 0, 0, text.clone(), 1], [20000, 200, 0, "!", 0]]);
        let s = verify(&log, &format!("{text}!")).unwrap();
        assert!(!s.typed_live);
        assert_eq!(s.pasted, 200);
    }

    #[test]
    fn big_unflagged_chunk_counts_as_pasted() {
        let text = "b".repeat(100);
        let log = json!([[0, 0, 0, text.clone(), 0], [60000, 100, 0, ".", 0]]);
        assert!(!verify(&log, &format!("{text}.")).unwrap().typed_live);
    }

    #[test]
    fn too_fast_is_not_typed_live() {
        let s = verify(
            &typed("This came in far too fast", 5),
            "This came in far too fast",
        )
        .unwrap();
        assert!(!s.typed_live);
    }

    #[test]
    fn bad_positions_fail() {
        assert!(verify(&json!([[0, 5, 0, "x", 0]]), "x").is_err());
        assert!(verify(&json!([[10, 0, 0, "x", 0], [5, 1, 0, "y", 0]]), "xy").is_err());
        assert!(verify(&json!([]), "").is_err());
    }
}
