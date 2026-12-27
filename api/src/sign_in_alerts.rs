//! Tells admins and moderators when someone signs in to their account from a browser that hasn't before.
//!
//! A browser is recognised by a random token in an HttpOnly cookie, not by its name or address:
//! those are easy to imitate, and addresses change all the time. Only the web app (and the
//! Android app, which is the same thing in a shell) keeps cookies, so a sign-in by a script
//! always counts as new. The audit log gets a line too, which other admins can see.
use chrono::Utc;
use uuid::Uuid;

use crate::{
    auth::ClientInfo,
    error::AppResult,
    lang::{self, Lang},
    mailer::{self, Template},
    ratelimit,
    routes::admin::audit,
    state::AppState,
};

/// Called for every finished sign-in. Returns a token for this browser to keep when it's new.
/// A problem here never stops anyone from signing in.
pub async fn check(s: &AppState, user: Uuid, client: &ClientInfo) -> Option<String> {
    look(s, user, client).await.unwrap_or_else(|e| {
        tracing::warn!(user = %user, "checking an admin's device failed: {e}");
        None
    })
}

async fn look(s: &AppState, user: Uuid, client: &ClientInfo) -> AppResult<Option<String>> {
    let admin: Option<(Option<String>, String)> = sqlx::query_as(
        "SELECT CASE WHEN email_verified_at IS NOT NULL THEN email::text END, display_name \
         FROM users WHERE id = $1 AND role <> 'user'",
    )
    .bind(user)
    .fetch_optional(&s.db)
    .await?;
    let Some((email, name)) = admin else {
        return Ok(None);
    };
    if let Some(token) = &client.device {
        let known = sqlx::query(
            "UPDATE known_devices SET last_seen = now() WHERE user_id = $1 AND token_hash = $2",
        )
        .bind(user)
        .bind(mailer::token_hash(token))
        .execute(&s.db)
        .await?
        .rows_affected();
        if known > 0 {
            return Ok(None);
        }
    }
    let token = client.web.then(mailer::new_token);
    if let Some(t) = &token {
        sqlx::query("INSERT INTO known_devices (user_id, token_hash) VALUES ($1, $2)")
            .bind(user)
            .bind(mailer::token_hash(t))
            .execute(&s.db)
            .await?;
    }
    let device = device_name(Lang::EN, &client.user_agent);
    let note = format!("{device} at {}", client.ip);
    audit(s, user, "new_device_sign_in", "user", user, &note).await?;
    // Signing in over and over can't flood the inbox: the first few emails say enough.
    let few = ratelimit::check(s, &format!("signinmail:{user}"), 10, 3600)
        .await
        .is_ok();
    if let (Some(email), true) = (email, few) {
        let link = format!("{}/settings?s=sessions", s.config.public_url);
        let mail = template(lang::of(s, user).await, &client.user_agent, &client.ip);
        mailer::send(s, Some(user), &email, &name, &mail, &link).await?;
    }
    Ok(token)
}

/// Every browser counts as new again. For when someone changes their password or signs out
/// everywhere, which is what they'd do after a sign-in that wasn't theirs.
pub async fn forget(s: &AppState, user: Uuid) -> AppResult<()> {
    sqlx::query("DELETE FROM known_devices WHERE user_id = $1")
        .bind(user)
        .execute(&s.db)
        .await?;
    Ok(())
}

fn template(l: Lang, user_agent: &str, ip: &str) -> Template {
    let now = Utc::now();
    let when = l.fill(
        "{date} at {time} UTC",
        &[
            ("date", &l.date(now)),
            ("time", &now.format("%H:%M").to_string()),
        ],
    );
    Template {
        kind: "new_sign_in",
        lang: l,
        subject: l.tr("New sign-in to your Human account").into(),
        intro: l.fill(
            "Someone signed in to your account from a browser we haven't seen before: {device}, from {ip}, on {when}. If that was you, there's nothing to do.",
            &[("device", &device_name(l, user_agent)), ("ip", ip), ("when", &when)],
        )
        .into(),
        button: l.tr("See where you're signed in").into(),
        outro: l.tr("If it wasn't you, change your password right away. That signs out every other device. Then turn on the second sign-in step, so a password alone isn't enough.").into(),
    }
}

/// "Chrome on Windows" from a user agent. Only words from this list, so nothing a stranger
/// sends ends up in the email.
fn device_name(l: Lang, ua: &str) -> String {
    let pick = |list: &[(&str, &str)], other: &'static str| {
        list.iter()
            .find(|(sign, _)| ua.contains(sign))
            .map_or(other, |(_, name)| name)
            .to_string()
    };
    let app = pick(
        &[
            ("Edg/", "Edge"),
            ("Firefox/", "Firefox"),
            ("Chrome/", "Chrome"),
            ("Safari/", "Safari"),
        ],
        l.tr("An unknown app"),
    );
    let os = pick(
        &[
            ("Android", "Android"),
            ("iPhone", "iPhone"),
            ("iPad", "iPad"),
            ("Mac OS", "Mac"),
            ("Windows", "Windows"),
            ("Linux", "Linux"),
        ],
        l.tr("an unknown device"),
    );
    l.fill("{app} on {os}", &[("app", &app), ("os", &os)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devices_get_plain_names() {
        let chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
        assert_eq!(device_name(Lang::EN, chrome), "Chrome on Windows");
        assert_eq!(
            device_name(Lang::EN, &format!("{chrome} Edg/143.0")),
            "Edge on Windows"
        );
        assert_eq!(
            device_name(Lang::EN, "Click http://evil.example"),
            "An unknown app on an unknown device"
        );
    }
}
