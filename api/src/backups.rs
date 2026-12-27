//! What the backup service (backup/backup.sh) last reported, for the admin dashboard.
use std::{fs, path::Path};

const DIR: &str = "/run/backup";
const HOUR: i64 = 3600;

#[derive(Default)]
pub struct Status {
    /// When the last good backup finished, in Unix seconds.
    ok: Option<i64>,
    /// When it was last copied to other storage. None when that isn't set up.
    offsite: Option<i64>,
    /// Why the latest try failed. Gone after the next good one.
    error: Option<String>,
}

impl Status {
    pub fn read() -> Self {
        let read = |name: &str| fs::read_to_string(Path::new(DIR).join(name)).ok();
        let time = |name: &str| read(name).and_then(|s| s.trim().parse().ok());
        Status {
            ok: time("ok"),
            offsite: time("offsite"),
            error: read("error").map(|s| s.trim().to_string()),
        }
    }

    /// Level, title and detail for the Security tab.
    pub fn describe(&self, now: i64) -> (&'static str, &'static str, String) {
        let last = match self.ok {
            Some(t) => format!("The last good one finished {}.", ago(now - t)),
            None => "There is no good one yet.".into(),
        };
        if let Some(e) = &self.error {
            return ("bad", "The last backup failed", format!("{e}. {last}"));
        }
        match self.ok {
            None => (
                "warn",
                "No backups yet",
                "On a server, the first one runs a few minutes after the start. On your computer, run scripts/backup.sh (backup.ps1 on Windows).".into(),
            ),
            Some(t) if now - t > 26 * HOUR => (
                "warn",
                "Backups are out of date",
                format!("{last} On a server they run every night: see `docker compose logs backup`."),
            ),
            Some(_) if self.offsite.is_none() => (
                "warn",
                "Backups are only on this server",
                format!("{last} If the server is lost, they are too. Set OFFSITE_BUCKET to keep an encrypted copy elsewhere: see docs/LAUNCH.md."),
            ),
            Some(_) => (
                "ok",
                "Backups are running",
                format!("{last} It was test-restored and copied to other storage."),
            ),
        }
    }
}

fn ago(seconds: i64) -> String {
    match seconds / HOUR {
        ..=0 => "less than an hour ago".into(),
        1 => "an hour ago".into(),
        h @ 2..=47 => format!("{h} hours ago"),
        h => format!("{} days ago", h / 24),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000;

    fn level(ok: Option<i64>, offsite: Option<i64>, error: Option<&str>) -> &'static str {
        let s = Status {
            ok,
            offsite,
            error: error.map(String::from),
        };
        s.describe(NOW).0
    }

    #[test]
    fn only_fresh_offsite_backups_are_fine() {
        let fresh = Some(NOW - 5 * HOUR);
        assert_eq!(level(fresh, fresh, None), "ok");
        assert_eq!(level(fresh, None, None), "warn");
        assert_eq!(level(Some(NOW - 30 * HOUR), fresh, None), "warn");
        assert_eq!(level(None, None, None), "warn");
        assert_eq!(level(fresh, fresh, Some("disk full")), "bad");
    }

    #[test]
    fn times_read_naturally() {
        assert_eq!(ago(60), "less than an hour ago");
        assert_eq!(ago(HOUR), "an hour ago");
        assert_eq!(ago(30 * HOUR), "30 hours ago");
        assert_eq!(ago(72 * HOUR), "3 days ago");
    }
}
