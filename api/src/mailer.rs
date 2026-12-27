//! Outgoing email: verification links, password resets and notification summaries.
//!
//! With SMTP_HOST set, emails go out through that server (any provider that speaks SMTP:
//! Resend, Postmark, SendGrid, Mailgun, Amazon SES, Brevo, Gmail...). Without it, each email
//! is only recorded in `email_outbox` and the server log, and in dev mode the endpoints
//! hand the link back to the app so the flows can be tried end to end.
//!
//! One-time links carry a random token. Only its SHA-256 is stored (in Redis, with an
//! expiry), so a leaked Redis dump or outbox row can't be replayed.
use std::{borrow::Cow, time::Duration};

use hmac::{Hmac, KeyInit, Mac};
use lettre::{
    message::{
        header::{ContentType, Header, HeaderName, HeaderValue},
        Mailbox, MultiPart, SinglePart,
    },
    transport::smtp::authentication::Credentials,
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
};
use rand::RngCore;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{config::Smtp, error::AppResult, lang::Lang, state::AppState};

/// How long a link works.
pub const VERIFY_TTL_SECS: u64 = 48 * 3600;
pub const RESET_TTL_SECS: u64 = 3600;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Purpose {
    Verify,
    Reset,
}

impl Purpose {
    fn key(self) -> &'static str {
        match self {
            Purpose::Verify => "verify",
            Purpose::Reset => "reset",
        }
    }
    fn ttl(self) -> u64 {
        match self {
            Purpose::Verify => VERIFY_TTL_SECS,
            Purpose::Reset => RESET_TTL_SECS,
        }
    }
}

pub fn new_token() -> String {
    let mut b = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut b);
    hex(&b)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn token_hash(token: &str) -> String {
    hex(&Sha256::digest(token.trim().as_bytes()))
}

/// Makes a one-time token for this person and address. Any earlier token for the same
/// purpose stops working, so only the newest email's link counts.
pub async fn issue_token(
    s: &AppState,
    purpose: Purpose,
    user: Uuid,
    email: &str,
) -> AppResult<String> {
    let token = new_token();
    let hash = token_hash(&token);
    let mut r = s.redis.clone();
    let latest = format!("emailtok:latest:{}:{user}", purpose.key());
    let old: Option<String> = redis::cmd("GETSET")
        .arg(&latest)
        .arg(&hash)
        .query_async(&mut r)
        .await?;
    let mut pipe = redis::pipe();
    pipe.atomic();
    if let Some(old) = old {
        pipe.del(format!("emailtok:{}:{old}", purpose.key()))
            .ignore();
    }
    pipe.set_ex(
        format!("emailtok:{}:{hash}", purpose.key()),
        format!("{user}|{email}"),
        purpose.ttl(),
    )
    .ignore()
    .expire(&latest, purpose.ttl() as i64)
    .ignore();
    pipe.query_async::<()>(&mut r).await?;
    Ok(token)
}

/// Uses up a token. Returns who it was for and the address it was sent to.
pub async fn take_token(
    s: &AppState,
    purpose: Purpose,
    token: &str,
) -> AppResult<Option<(Uuid, String)>> {
    if token.trim().len() != 64 {
        return Ok(None);
    }
    let mut r = s.redis.clone();
    let val: Option<String> = redis::cmd("GETDEL")
        .arg(format!("emailtok:{}:{}", purpose.key(), token_hash(token)))
        .query_async(&mut r)
        .await?;
    Ok(val.and_then(|v| {
        let (id, email) = v.split_once('|')?;
        Some((id.parse().ok()?, email.to_string()))
    }))
}

/// The words of an email, with `{link}` where the one-time link goes.
/// Fixed emails use borrowed text, in English until `to` translates it; the others build their own.
pub struct Template {
    pub kind: &'static str,
    pub lang: Lang,
    pub subject: Cow<'static, str>,
    pub intro: Cow<'static, str>,
    pub button: Cow<'static, str>,
    pub outro: Cow<'static, str>,
}

impl Template {
    /// A fixed email in the reader's language.
    pub fn to(self, lang: Lang) -> Self {
        let tr = |text| match text {
            Cow::Borrowed(english) => Cow::Borrowed(lang.tr(english)),
            own => own,
        };
        Self {
            kind: self.kind,
            lang,
            subject: tr(self.subject),
            intro: tr(self.intro),
            button: tr(self.button),
            outro: tr(self.outro),
        }
    }
}

pub const VERIFY: Template = Template {
    kind: "verify_email",
    lang: Lang::EN,
    subject: Cow::Borrowed("Confirm your email for Human"),
    intro: Cow::Borrowed("Tap the button to confirm this is your email address. It keeps your account yours: we use it to help you back in if you forget your password."),
    button: Cow::Borrowed("Confirm my email"),
    outro: Cow::Borrowed("The link works for 48 hours. If you didn't sign up for Human, ignore this email and nothing will happen."),
};

pub const RESET: Template = Template {
    kind: "password_reset",
    lang: Lang::EN,
    subject: Cow::Borrowed("Reset your Human password"),
    intro: Cow::Borrowed("Someone (hopefully you) asked to reset the password for your Human account. Tap the button to choose a new one."),
    button: Cow::Borrowed("Choose a new password"),
    outro: Cow::Borrowed("The link works for one hour and only once. If you didn't ask for this, ignore this email: your password stays the same."),
};

/// To someone who wrote to support without signing in. The link is their private way back.
pub const SUPPORT_RECEIVED: Template = Template {
    kind: "support_received",
    lang: Lang::EN,
    subject: Cow::Borrowed("We got your message to Human support"),
    intro: Cow::Borrowed("Thanks for writing to us. A person on the Human team will read your message and reply, usually within a day. You can add details or read our reply any time from your ticket."),
    button: Cow::Borrowed("Open my ticket"),
    outro: Cow::Borrowed("Keep this email: the link is private to you. If you didn't write to us, you can ignore it."),
};

pub const SUPPORT_REPLY: Template = Template {
    kind: "support_reply",
    lang: Lang::EN,
    subject: Cow::Borrowed("Human support replied to your ticket"),
    intro: Cow::Borrowed("There's news on your support ticket. Open it to read the latest from the team and answer if you need to."),
    button: Cow::Borrowed("Read the reply"),
    outro: Cow::Borrowed("This link replaces the ones in earlier emails about this ticket. Keep it private."),
};

fn hello(lang: Lang, name: &str) -> String {
    let name = greeting(name).unwrap_or(lang.tr("there"));
    lang.fill("Hi {name},", &[("name", name)])
}

pub fn render_text(t: &Template, name: &str, link: &str) -> String {
    format!(
        "{}\n\n{}\n\n{}: {link}\n\n{}\n\n{}\n",
        hello(t.lang, name),
        t.intro,
        t.button,
        t.outro,
        t.lang.tr("Human, made by hand for humans"),
    )
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub fn render_html(t: &Template, name: &str, link: &str) -> String {
    let link = esc(link);
    format!(
        r#"<!doctype html><html lang="{lang}"><body style="margin:0;padding:24px;background:#f5f3ee;font-family:Helvetica,Arial,sans-serif;color:#111">
<div style="max-width:480px;margin:0 auto;background:#fff;border:1px solid #e6e2d8;border-radius:14px;padding:28px">
<div style="font-size:22px;font-weight:700;letter-spacing:-0.5px;margin-bottom:18px">Human</div>
<p style="margin:0 0 12px">{hello}</p>
<p style="margin:0 0 22px;line-height:1.5">{intro}</p>
<p style="margin:0 0 22px"><a href="{link}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:12px 20px;border-radius:999px;font-weight:600">{button}</a></p>
<p style="margin:0 0 8px;font-size:13px;color:#555;line-height:1.5">{outro}</p>
<p style="margin:0;font-size:12px;color:#888;word-break:break-all">{paste}</p>
</div></body></html>"#,
        lang = t.lang.code(),
        hello = esc(&hello(t.lang, name)),
        paste = t
            .lang
            .fill("Or paste this link: {link}", &[("link", &link)]),
        intro = esc(&t.intro),
        button = esc(&t.button),
        outro = esc(&t.outro),
    )
}

/// The link printed in the stored copy of an email. Outside dev mode the real link is
/// never stored: anyone who could read the outbox (admins, backups) could otherwise
/// take over the account.
fn stored_link(s: &AppState, link: &str) -> String {
    if s.config.dev_mode {
        link.to_string()
    } else {
        "(one-time link hidden)".into()
    }
}

/* ---------- Turning summaries off from the email itself ---------- */

fn unsubscribe_mac(key: &str, user: Uuid) -> Hmac<Sha256> {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key.as_bytes())
        .expect("HMAC takes a key of any length");
    mac.update(b"email-summary-off:");
    mac.update(user.as_bytes());
    mac
}

/// Signs "turn off summaries for this person". It works signed out, never expires, and is good
/// for nothing else.
pub fn unsubscribe_token(key: &str, user: Uuid) -> String {
    let sig = unsubscribe_mac(key, user).finalize().into_bytes();
    format!("{}.{}", user.simple(), hex(&sig))
}

/// Who an unsubscribe token is for, if we signed it.
pub fn read_unsubscribe_token(key: &str, token: &str) -> Option<Uuid> {
    let (user, sig) = token.trim().split_once('.')?;
    let user: Uuid = user.parse().ok()?;
    if sig.len() != 64 || !sig.is_ascii() {
        return None;
    }
    let sig: Vec<u8> = (0..64)
        .step_by(2)
        .map(|i| u8::from_str_radix(&sig[i..i + 2], 16).ok())
        .collect::<Option<_>>()?;
    unsubscribe_mac(key, user).verify_slice(&sig).ok()?;
    Some(user)
}

/// The two addresses that turn summaries off: a page for people, and one that mail apps call
/// themselves from their own "Unsubscribe" button (RFC 8058).
pub struct Unsubscribe {
    page: String,
    one_click: String,
}

impl Unsubscribe {
    pub fn new(s: &AppState, user: Uuid) -> Self {
        let base = s.config.public_url.trim_end_matches('/');
        let token = unsubscribe_token(&s.config.jwt_secret, user);
        Self {
            page: format!("{base}/unsubscribe?token={token}"),
            one_click: format!("{base}/api/email/unsubscribe?token={token}"),
        }
    }
}

macro_rules! text_header {
    ($type:ident, $name:literal) => {
        #[derive(Clone)]
        struct $type(String);

        impl Header for $type {
            fn name() -> HeaderName {
                HeaderName::new_from_ascii_str($name)
            }
            fn parse(s: &str) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
                Ok(Self(s.into()))
            }
            fn display(&self) -> HeaderValue {
                HeaderValue::new(Self::name(), self.0.clone())
            }
        }
    };
}
text_header!(ListUnsubscribe, "List-Unsubscribe");
text_header!(ListUnsubscribePost, "List-Unsubscribe-Post");

/// Records an email and sends it in the background. Returns the link when the app may
/// show it itself (dev mode without an email provider), so flows can be tested locally.
pub async fn send(
    s: &AppState,
    user: Option<Uuid>,
    to: &str,
    name: &str,
    t: &Template,
    link: &str,
) -> AppResult<Option<String>> {
    send_with(s, user, to, name, t, link, None).await
}

/// `send`, for emails people can turn off: adds the ways to do that.
pub async fn send_with(
    s: &AppState,
    user: Option<Uuid>,
    to: &str,
    name: &str,
    t: &Template,
    link: &str,
    unsubscribe: Option<Unsubscribe>,
) -> AppResult<Option<String>> {
    let id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO email_outbox (id, user_id, to_email, kind, subject, body) VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(user)
    .bind(to)
    .bind(t.kind)
    .bind(t.subject.as_ref())
    .bind(render_text(t, name, &stored_link(s, link)))
    .execute(&s.db)
    .await?;

    let Some(smtp) = s.config.smtp.clone() else {
        if s.config.dev_mode {
            tracing::info!("[dev email] {} to {to}: {link}", t.kind);
        } else {
            tracing::warn!("{} to {to} not sent: no SMTP_HOST configured", t.kind);
        }
        mark(s, id, "logged", "").await;
        return Ok(s.config.dev_mode.then(|| link.to_string()));
    };

    let msg = build_message(&s.config.mail_from, to, t, name, link, unsubscribe.as_ref());
    let st = s.clone();
    tokio::spawn(async move {
        let res = match msg {
            Ok(m) => deliver(&smtp, m).await,
            Err(e) => Err(e),
        };
        match res {
            Ok(()) => mark(&st, id, "sent", "").await,
            Err(e) => {
                tracing::warn!(email_id = %id, "email failed: {e}");
                mark(&st, id, "failed", &e.chars().take(300).collect::<String>()).await;
            }
        }
    });
    Ok(None)
}

/// The name after "Hi". Anyone can type any name next to someone else's address, so a name
/// that could carry a link, an address or a sentence isn't repeated in an email from us.
fn greeting(name: &str) -> Option<&str> {
    let name = name.trim();
    let looks_like_a_name = !name.is_empty()
        && name.chars().count() <= 40
        && name.split_whitespace().count() <= 5
        && !name.contains("://")
        && !name.contains(['@', '/', '\\', ':', '<', '>', '!', '?', '$'])
        && !name.contains(|c: char| c.is_control() || c.is_ascii_digit())
        // "J. R. Smith" is fine, "win.example" is a link in most mail apps.
        && !name
            .split_whitespace()
            .any(|w| w.trim_end_matches('.').contains('.'));
    looks_like_a_name.then_some(name)
}

async fn mark(s: &AppState, id: Uuid, status: &str, error: &str) {
    let _ = sqlx::query(
        "UPDATE email_outbox SET status = $2, error = $3, sent_at = CASE WHEN $2 IN ('sent', 'logged') THEN now() END WHERE id = $1",
    )
    .bind(id)
    .bind(status)
    .bind(error)
    .execute(&s.db)
    .await;
}

pub fn build_message(
    from: &str,
    to: &str,
    t: &Template,
    name: &str,
    link: &str,
    unsubscribe: Option<&Unsubscribe>,
) -> Result<Message, String> {
    let from: Mailbox = from
        .parse()
        .map_err(|e| format!("MAIL_FROM is not a valid address: {e}"))?;
    let to: Mailbox = to.parse().map_err(|e| format!("bad recipient: {e}"))?;
    let mut builder = Message::builder()
        .from(from)
        .to(to)
        .subject(t.subject.as_ref());
    let mut text = render_text(t, name, link);
    let mut html = render_html(t, name, link);
    if let Some(u) = unsubscribe {
        builder = builder
            .header(ListUnsubscribe(format!("<{}>", u.one_click)))
            .header(ListUnsubscribePost("List-Unsubscribe=One-Click".into()));
        let off = t.lang.tr("Turn off these emails");
        text.push_str(&format!("\n{off}: {}\n", u.page));
        html = html.replace(
            "</div></body></html>",
            &format!(
                r#"<p style="margin:14px 0 0;font-size:12px"><a href="{}" style="color:#555">{off}</a></p></div></body></html>"#,
                esc(&u.page)
            ),
        );
    }
    builder
        .multipart(
            MultiPart::alternative()
                .singlepart(
                    SinglePart::builder()
                        .header(ContentType::TEXT_PLAIN)
                        .body(text),
                )
                .singlepart(
                    SinglePart::builder()
                        .header(ContentType::TEXT_HTML)
                        .body(html),
                ),
        )
        .map_err(|e| e.to_string())
}

fn transport(smtp: &Smtp) -> Result<AsyncSmtpTransport<Tokio1Executor>, String> {
    let builder = match smtp.security.as_str() {
        "tls" => AsyncSmtpTransport::<Tokio1Executor>::relay(&smtp.host),
        "starttls" => AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp.host),
        _ => Ok(AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(
            &smtp.host,
        )),
    }
    .map_err(|e| e.to_string())?
    .port(smtp.port)
    .timeout(Some(Duration::from_secs(20)));
    let builder = if smtp.username.is_empty() {
        builder
    } else {
        builder.credentials(Credentials::new(
            smtp.username.clone(),
            smtp.password.clone(),
        ))
    };
    Ok(builder.build())
}

async fn deliver(smtp: &Smtp, msg: Message) -> Result<(), String> {
    transport(smtp)?
        .send(msg)
        .await
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Checks the SMTP settings by connecting and logging in, without sending anything.
pub async fn test_connection(smtp: &Smtp) -> Result<(), String> {
    match transport(smtp)?.test_connection().await {
        Ok(true) => Ok(()),
        Ok(false) => Err("the server didn't answer".into()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_long_random_and_hashed() {
        let a = new_token();
        let b = new_token();
        assert_eq!(a.len(), 64);
        assert_ne!(a, b);
        assert_eq!(token_hash(&a).len(), 64);
        assert_ne!(token_hash(&a), a);
        assert_eq!(token_hash(&a), token_hash(&format!(" {a} ")));
    }

    #[test]
    fn greetings_repeat_only_names() {
        for ok in [
            "Ana",
            "J. R. Smith",
            "José María O'Neil",
            "李小龍",
            "Anne-Marie",
        ] {
            assert_eq!(greeting(ok), Some(ok));
        }
        for bad in [
            "",
            "Claim it at win.example",
            "https://evil.example",
            "me@evil.example",
            "You won $500!",
            "your account closes today unless you call",
            "Ana\nsecond line",
        ] {
            assert_eq!(greeting(bad), None, "{bad}");
        }
    }

    #[test]
    fn html_email_escapes_names() {
        let link = "https://h.example/verify-email?token=a&b";
        let html = render_html(&VERIFY, "Ana & Ben", link);
        assert!(html.contains("Hi Ana &amp; Ben,"));
        assert!(html.contains("token=a&amp;b"));
        // Not a name at all, so it isn't repeated.
        let html = render_html(&VERIFY, "<script>x</script>", link);
        assert!(!html.contains("script"));
        assert!(html.contains("Hi there,"));
    }

    #[test]
    fn text_email_has_link() {
        let t = render_text(&RESET, "Ana", "https://h.example/reset-password?token=abc");
        assert!(t.starts_with("Hi Ana,"));
        assert!(t.contains("https://h.example/reset-password?token=abc"));
    }

    #[test]
    fn emails_come_in_the_readers_language() {
        let mail = VERIFY.to(Lang::new("ms"));
        assert_eq!(mail.subject, "Sahkan e-mel anda untuk Human");
        let text = render_text(&mail, "Siti", "https://h.example/x");
        assert!(text.starts_with("Hai Siti,"));
        let html = render_html(&mail, "Siti", "https://h.example/x");
        assert!(html.contains(r#"<html lang="ms">"#));
        for english in ["Hi ", "Or paste", "Tap the", "works for"] {
            assert!(
                !text.contains(english) && !html.contains(english),
                "{english}"
            );
        }
    }

    #[test]
    fn message_builds_with_both_parts() {
        let m = build_message(
            "Human <no-reply@h.example>",
            "ana@example.com",
            &VERIFY,
            "Ana",
            "https://h.example/x",
            None,
        )
        .unwrap();
        assert!(!String::from_utf8(m.formatted())
            .unwrap()
            .contains("List-Unsubscribe"));
        let raw = String::from_utf8(m.formatted()).unwrap();
        assert!(raw.contains("Subject: Confirm your email for Human"));
        assert!(raw.contains("text/plain"));
        assert!(raw.contains("text/html"));
        assert!(build_message(
            "not an address",
            "ana@example.com",
            &VERIFY,
            "Ana",
            "x",
            None
        )
        .is_err());
    }

    #[test]
    fn summaries_can_be_turned_off_from_the_email() {
        let u = Unsubscribe {
            page: "https://h.example/unsubscribe?token=t".into(),
            one_click: "https://h.example/api/email/unsubscribe?token=t".into(),
        };
        let m = build_message(
            "Human <no-reply@h.example>",
            "ana@example.com",
            &VERIFY,
            "Ana",
            "https://h.example/x",
            Some(&u),
        )
        .unwrap();
        let raw = String::from_utf8(m.formatted()).unwrap();
        assert!(raw.contains("List-Unsubscribe-Post: List-Unsubscribe=One-Click"));
        assert!(raw.contains("<https://h.example/api/email/unsubscribe?token=t>"));
        assert_eq!(raw.matches("Turn off these emails").count(), 2);
    }

    #[test]
    fn unsubscribe_tokens_only_work_for_whom_they_were_signed() {
        let (a, b) = (Uuid::now_v7(), Uuid::now_v7());
        let t = unsubscribe_token("key", a);
        assert_eq!(read_unsubscribe_token("key", &t), Some(a));
        assert_eq!(read_unsubscribe_token("other key", &t), None);
        let forged = t.replace(&a.simple().to_string(), &b.simple().to_string());
        assert_eq!(read_unsubscribe_token("key", &forged), None);
        for bad in ["", ".", "x.y", &t[..t.len() - 1], &"é".repeat(40)] {
            assert_eq!(read_unsubscribe_token("key", bad), None, "{bad}");
        }
    }
}
