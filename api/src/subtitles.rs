//! Subtitles on videos: typed or uploaded by the person who posts, never generated.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    content::MediaView,
    error::{AppError, AppResult},
};

/// One line, shown from `start` to `end` (both in milliseconds).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Line {
    pub start: i32,
    pub end: i32,
    pub text: String,
}

const MAX_LINES: usize = 3000;
const MAX_TEXT: usize = 200;
/// The app may know a video's length a little less exactly than the server does.
const SLACK_MS: i32 = 1000;

/// What to store for each photo or video of a post, in the same order: `None` where there are no
/// subtitles.
pub fn check(input: Vec<Vec<Line>>, media: &[MediaView]) -> AppResult<Vec<Option<Value>>> {
    if input.len() > media.len() {
        return Err(AppError::BadRequest(
            "There are subtitles for more videos than the post has".into(),
        ));
    }
    input
        .into_iter()
        .zip(media)
        .map(|(lines, m)| {
            let lines = tidy(lines, m.duration_ms)?;
            if lines.is_empty() {
                return Ok(None);
            }
            if m.media_type != "video" {
                return Err(AppError::BadRequest("Subtitles only go on videos".into()));
            }
            Ok(Some(serde_json::json!(lines)))
        })
        .collect()
}

fn tidy(lines: Vec<Line>, duration_ms: Option<i32>) -> AppResult<Vec<Line>> {
    let mut out: Vec<Line> = lines
        .into_iter()
        .map(|l| Line {
            text: l.text.trim().to_string(),
            ..l
        })
        .filter(|l| !l.text.is_empty())
        .collect();
    if out.len() > MAX_LINES {
        return Err(AppError::BadRequest(format!(
            "A video can have up to {MAX_LINES} lines of subtitles"
        )));
    }
    if out.iter().any(|l| l.text.chars().count() > MAX_TEXT) {
        return Err(AppError::BadRequest(format!(
            "Keep each line of subtitles under {MAX_TEXT} characters"
        )));
    }
    if out.iter().any(|l| l.start < 0 || l.end <= l.start) {
        return Err(AppError::BadRequest(
            "Each line of subtitles has to end after it starts".into(),
        ));
    }
    if let Some(d) = duration_ms {
        if out.iter().any(|l| l.start > d.saturating_add(SLACK_MS)) {
            return Err(AppError::BadRequest(
                "Some subtitles start after the video ends".into(),
            ));
        }
    }
    out.sort_by_key(|l| l.start);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(start: i32, end: i32, text: &str) -> Line {
        Line {
            start,
            end,
            text: text.into(),
        }
    }

    #[test]
    fn puts_lines_in_order_and_drops_empty_ones() {
        let out = tidy(
            vec![
                line(2000, 3000, " b "),
                line(0, 900, "a"),
                line(1000, 1500, "  "),
            ],
            Some(3000),
        )
        .unwrap();
        assert_eq!(out, vec![line(0, 900, "a"), line(2000, 3000, "b")]);
    }

    #[test]
    fn refuses_lines_that_cannot_be_shown() {
        assert!(tidy(vec![line(1000, 1000, "a")], None).is_err());
        assert!(tidy(vec![line(-1, 1000, "a")], None).is_err());
        assert!(tidy(vec![line(9000, 9500, "a")], Some(3000)).is_err());
        assert!(tidy(vec![line(0, 1, &"x".repeat(MAX_TEXT + 1))], None).is_err());
        assert!(tidy(vec![line(0, 1, "a"); MAX_LINES + 1], None).is_err());
    }
}
