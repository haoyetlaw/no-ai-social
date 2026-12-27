use crate::error::AppError;

pub fn username(u: &str) -> Result<String, AppError> {
    let u = u.trim().to_lowercase();
    let ok_chars = u
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '.');
    if u.len() < 3
        || u.len() > 30
        || !ok_chars
        || u.starts_with('.')
        || u.ends_with('.')
        || u.contains("..")
    {
        return Err(AppError::BadRequest(
            "Usernames are 3 to 30 characters: letters, numbers, underscores and dots".into(),
        ));
    }
    if RESERVED.contains(&u.as_str()) {
        return Err(AppError::BadRequest("That username isn't available".into()));
    }
    Ok(u)
}

/// Names that clash with app pages, such as /settings.
const RESERVED: &[&str] = &[
    "admin",
    "api",
    "media",
    "login",
    "signup",
    "welcome",
    "unsubscribe",
    "invite",
    "settings",
    "search",
    "explore",
    "prompt",
    "reels",
    "activity",
    "notifications",
    "messages",
    "stories",
    "p",
    "reel",
    "about",
    "privacy",
    "terms",
    "legal",
    "rules",
    "help",
    "support",
    "root",
    "system",
    "assets",
    "healthz",
    "tags",
];

pub fn display_name(n: &str) -> Result<String, AppError> {
    let n = n.trim().to_string();
    if n.chars().count() > 50 {
        return Err(AppError::BadRequest(
            "Names can be at most 50 characters".into(),
        ));
    }
    Ok(n)
}

pub fn bio(b: &str) -> Result<String, AppError> {
    let b = b.trim().to_string();
    if b.chars().count() > 150 {
        return Err(AppError::BadRequest(
            "Bios can be at most 150 characters".into(),
        ));
    }
    Ok(b)
}

pub fn email(e: &str) -> Result<String, AppError> {
    let e = e.trim().to_lowercase();
    let valid = match e.split_once('@') {
        Some((local, domain)) => {
            !local.is_empty()
                && domain.contains('.')
                && !domain.starts_with('.')
                && !e.contains(|c: char| {
                    c.is_whitespace() || c.is_control() || "<>,;:\"()".contains(c)
                })
                && !domain.contains('@')
        }
        None => false,
    };
    if !valid || e.len() > 254 {
        return Err(AppError::BadRequest("Enter a valid email address".into()));
    }
    Ok(e)
}

pub fn password(p: &str) -> Result<(), AppError> {
    if p.chars().count() < 8 || p.len() > 200 {
        return Err(AppError::BadRequest(
            "Passwords need at least 8 characters".into(),
        ));
    }
    Ok(())
}

/// Phone numbers in international format, such as +60123456789.
pub fn phone(p: &str) -> Result<String, AppError> {
    let cleaned: String = p
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '(' && *c != ')')
        .collect();
    let digits = cleaned.strip_prefix('+').unwrap_or("");
    if digits.len() < 8 || digits.len() > 15 || !digits.chars().all(|c| c.is_ascii_digit()) {
        return Err(AppError::BadRequest(
            "Enter your number with the country code, like +60123456789".into(),
        ));
    }
    Ok(cleaned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usernames() {
        assert_eq!(username(" Clement_01 ").unwrap(), "clement_01");
        assert!(username("ab").is_err());
        assert!(username(".abc").is_err());
        assert!(username("a..b").is_err());
        assert!(username("hey there").is_err());
        assert!(username("Settings").is_err());
    }

    #[test]
    fn phones() {
        assert_eq!(phone("+60 12-345 6789").unwrap(), "+60123456789");
        assert!(phone("0123456789").is_err());
        assert!(phone("+12ab").is_err());
    }

    #[test]
    fn emails() {
        assert_eq!(email(" A@B.com ").unwrap(), "a@b.com");
        assert!(email("nope").is_err());
        assert!(email("a@b").is_err());
        assert!(email("a@b.com,c@d.com").is_err());
        assert!(email("a@b@c.com").is_err());
        assert!(email("a\n@b.com").is_err());
    }
}
