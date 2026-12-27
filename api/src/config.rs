use std::env;

#[derive(Clone)]
pub struct Config {
    pub database_url: String,
    pub redis_url: String,
    pub jwt_secret: String,
    pub worker_url: String,
    /// When unset, Google sign-in runs in a dev mode that skips Google.
    pub google_client_id: Option<String>,
    /// Emails that become admins when they sign up.
    pub admin_emails: Vec<String>,
    pub bind_addr: String,
    /// Test shortcuts: phone codes are shown in the app and Google sign-in is simulated
    /// when GOOGLE_CLIENT_ID is unset. Must be false on a real server.
    pub dev_mode: bool,
    /// Optional. Without it, GIF search shows built-in sample GIFs.
    pub giphy_api_key: Option<String>,
    /// Origins allowed to call the API from a browser, comma-separated. Empty means same-origin only.
    pub cors_origins: Vec<String>,
    /// "json" for one JSON object per log line (for log collectors), anything else for readable text.
    pub log_format: String,
    /// Where people reach the site, such as https://human.example. Used in links inside emails.
    pub public_url: String,
    /// Outgoing email. Without SMTP_HOST, emails are only recorded (admin dashboard, server
    /// log) and, in dev mode, their links are shown in the app.
    pub smtp: Option<Smtp>,
    /// Who emails come from, such as "Human <no-reply@human.example>".
    pub mail_from: String,
    /// Shared with the TURN server (coturn `static-auth-secret`). The API signs short-lived
    /// TURN logins with it, so calls can be relayed when two people can't connect directly.
    pub turn_secret: Option<String>,
    /// TURN addresses handed to the browser, such as "turn:turn.human.example:3478".
    /// Defaults to port 3478 on the PUBLIC_URL host.
    pub turn_urls: Vec<String>,
    /// STUN addresses for finding your public address. Defaults like TURN_URLS.
    pub stun_urls: Vec<String>,
    /// The person or company running the site, and where to write to them. Shown to everyone in
    /// the terms and the privacy policy.
    pub operator_name: String,
    pub contact_email: String,
}

#[derive(Clone)]
pub struct Smtp {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    /// "starttls" (port 587, the usual), "tls" (port 465) or "none" (local test servers only).
    pub security: String,
}

impl std::fmt::Debug for Config {
    // Secrets (JWT_SECRET, GIPHY_API_KEY, the database password) stay out of logs and panics.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("dev_mode", &self.dev_mode)
            .field("public_url", &self.public_url)
            .field("google_client_id", &self.google_client_id)
            .field("admin_emails", &self.admin_emails)
            .field("smtp", &self.smtp)
            .field("mail_from", &self.mail_from)
            .finish_non_exhaustive()
    }
}

impl std::fmt::Debug for Smtp {
    // Keeps the password out of logs and panics.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Smtp")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("security", &self.security)
            .finish_non_exhaustive()
    }
}

impl Config {
    pub fn from_env() -> Self {
        let get = |k: &str, d: &str| env::var(k).unwrap_or_else(|_| d.to_string());
        let mut c = Config {
            database_url: get(
                "DATABASE_URL",
                "postgres://social:social@localhost:5432/social",
            ),
            redis_url: get("REDIS_URL", "redis://localhost:6379"),
            jwt_secret: get("JWT_SECRET", "dev-secret-change-me"),
            worker_url: get("WORKER_URL", "http://localhost:8001"),
            google_client_id: env::var("GOOGLE_CLIENT_ID")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            admin_emails: get("ADMIN_EMAILS", "")
                .split(',')
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .collect(),
            bind_addr: get("BIND_ADDR", "0.0.0.0:8000"),
            dev_mode: get("DEV_MODE", "false") == "true",
            giphy_api_key: env::var("GIPHY_API_KEY")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            cors_origins: get("CORS_ORIGINS", "")
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect(),
            log_format: get("LOG_FORMAT", "text"),
            public_url: get("PUBLIC_URL", "http://localhost:8080")
                .trim_end_matches('/')
                .to_string(),
            smtp: env::var("SMTP_HOST")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(|host| {
                    let security = get("SMTP_SECURITY", "starttls").to_lowercase();
                    let default_port = if security == "tls" { "465" } else { "587" };
                    Smtp {
                        host: host.trim().to_string(),
                        port: get("SMTP_PORT", default_port).parse().unwrap_or(587),
                        username: get("SMTP_USERNAME", ""),
                        password: get("SMTP_PASSWORD", ""),
                        security,
                    }
                }),
            mail_from: get("MAIL_FROM", "Human <no-reply@localhost>"),
            turn_secret: env::var("TURN_SECRET")
                .ok()
                .filter(|s| !s.trim().is_empty()),
            turn_urls: list(&get("TURN_URLS", "")),
            stun_urls: list(&get("STUN_URLS", "")),
            operator_name: get("OPERATOR_NAME", "").trim().to_string(),
            contact_email: get("CONTACT_EMAIL", "").trim().to_string(),
        };
        let host = host_of(&c.public_url);
        if c.turn_urls.is_empty() {
            c.turn_urls = vec![
                format!("turn:{host}:3478?transport=udp"),
                format!("turn:{host}:3478?transport=tcp"),
            ];
        }
        if c.stun_urls.is_empty() {
            c.stun_urls = vec![format!("stun:{host}:3478")];
        }
        c
    }
}

fn list(v: &str) -> Vec<String> {
    v.split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// "https://human.example:8443/x" -> "human.example".
fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let authority = rest.split('/').next().unwrap_or(rest);
    let host = if authority.starts_with('[') {
        authority
            .split(']')
            .next()
            .map(|h| format!("{h}]"))
            .unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or(authority).to_string()
    };
    if host.is_empty() {
        "localhost".into()
    } else {
        host
    }
}

/// Only reachable from this computer.
fn is_local(host: &str) -> bool {
    ["localhost", "127.0.0.1", "[::1]"].contains(&host)
}

fn is_weak(secret: &str, min: usize) -> bool {
    secret.len() < min || secret.contains("change-me")
}

/// "postgres://user:secret@host/db" -> "secret". None when the address has no password, as with
/// databases that check who's connecting some other way.
fn password_of(url: &str) -> Option<&str> {
    let (login, _) = url.split_once("://")?.1.rsplit_once('@')?;
    login.split_once(':').map(|(_, password)| password)
}

impl Config {
    /// Settings the server refuses to start with. Lists all of them, so they can be fixed in one go.
    pub fn problems(&self) -> Vec<String> {
        let mut p = vec![];
        if let Some(smtp) = &self.smtp {
            if !["starttls", "tls", "none"].contains(&smtp.security.as_str()) {
                p.push("SMTP_SECURITY must be starttls, tls or none".into());
            }
        }
        if self.dev_mode {
            // Test mode on a public site hands every account to anyone who asks.
            if self.public_url.starts_with("https://") && !is_local(&host_of(&self.public_url)) {
                p.push(format!(
                    "DEV_MODE must be false on a public site ({}): in test mode anyone can sign in as anyone",
                    self.public_url
                ));
            }
            return p;
        }
        if is_weak(&self.jwt_secret, 32) {
            p.push(
                "JWT_SECRET must be a random string of at least 32 characters when DEV_MODE is off (openssl rand -hex 32)"
                    .into(),
            );
        }
        if password_of(&self.database_url).is_some_and(|pw| pw == "social" || is_weak(pw, 12)) {
            p.push("POSTGRES_PASSWORD (in DATABASE_URL) must be a random password of at least 12 characters when DEV_MODE is off (openssl rand -hex 24)".into());
        }
        if self.turn_secret.as_deref().is_some_and(|t| is_weak(t, 32)) {
            p.push("TURN_SECRET must be a random string of at least 32 characters, or anyone can send traffic through your call server (openssl rand -hex 32)".into());
        }
        if !self.public_url.starts_with("https://") && !is_local(&host_of(&self.public_url)) {
            p.push(format!(
                "PUBLIC_URL must start with https:// when DEV_MODE is off (it is {})",
                self.public_url
            ));
        }
        if self.smtp.as_ref().is_some_and(|m| m.security == "none") {
            p.push(
                "SMTP_SECURITY=none sends passwords in the clear; use it only with DEV_MODE=true"
                    .into(),
            );
        }
        p
    }

    /// Refuses unsafe settings.
    pub fn check(&self) -> anyhow::Result<()> {
        let p = self.problems();
        if p.is_empty() {
            return Ok(());
        }
        anyhow::bail!(
            "not starting, because of these settings:\n- {}",
            p.join("\n- ")
        )
    }

    /// Settings that work but that a real server should not run with. Shown at startup and
    /// on the admin dashboard's Security tab.
    pub fn warnings(&self) -> Vec<String> {
        let mut w = vec![];
        if self.dev_mode {
            w.push(
                "DEV_MODE is on: anyone can sign in as anyone. Turn it off on a real server."
                    .into(),
            );
        }
        if self.smtp.is_none() {
            w.push("No email provider (SMTP_HOST): verification and password reset emails are recorded but not sent.".into());
        }
        if self.google_client_id.is_none() {
            w.push(if self.dev_mode {
                "GOOGLE_CLIENT_ID is empty: Google sign-in is simulated.".into()
            } else {
                "GOOGLE_CLIENT_ID is empty: Google sign-in is off.".into()
            });
        }
        if !self.public_url.starts_with("https://") && !self.dev_mode {
            w.push(
                "PUBLIC_URL isn't https: fine on this computer, but nobody else should use this site."
                    .into(),
            );
        }
        if self.admin_emails.is_empty() {
            w.push("ADMIN_EMAILS is empty: nobody new can become an admin from the config.".into());
        }
        if self.smtp.is_some()
            && (self.mail_from.contains("example.com") || self.mail_from.contains("@localhost"))
        {
            w.push(format!(
                "MAIL_FROM is still {}: email providers refuse mail from a domain that isn't yours.",
                self.mail_from
            ));
        }
        if self.operator_name.is_empty() || self.contact_email.is_empty() {
            w.push("OPERATOR_NAME or CONTACT_EMAIL is empty: the privacy policy has to say who runs the site and how to reach them.".into());
        }
        if self.turn_secret.is_none() {
            w.push("TURN_SECRET is empty: calls only connect when both people can reach each other directly, which fails on many mobile and office networks.".into());
        }
        w
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Config {
        Config {
            database_url: format!("postgres://social:{}@db:5432/social", "p".repeat(24)),
            redis_url: String::new(),
            jwt_secret: "x".repeat(40),
            worker_url: String::new(),
            google_client_id: Some("id".into()),
            admin_emails: vec!["a@b.co".into()],
            bind_addr: String::new(),
            dev_mode: false,
            giphy_api_key: None,
            cors_origins: vec![],
            log_format: String::new(),
            public_url: "https://human.example".into(),
            smtp: Some(Smtp {
                host: "smtp.example".into(),
                port: 587,
                username: "u".into(),
                password: "secret-pass".into(),
                security: "starttls".into(),
            }),
            mail_from: "Human <no-reply@human.example>".into(),
            turn_secret: Some("t".repeat(40)),
            turn_urls: vec!["turn:human.example:3478".into()],
            stun_urls: vec!["stun:human.example:3478".into()],
            operator_name: "Human Example".into(),
            contact_email: "hello@human.example".into(),
        }
    }

    #[test]
    fn host_is_taken_from_public_url() {
        assert_eq!(host_of("https://human.example:8443/x"), "human.example");
        assert_eq!(host_of("http://localhost:8080"), "localhost");
        assert_eq!(host_of("http://[::1]:8080"), "[::1]");
    }

    #[test]
    fn turn_secret_is_strong_or_missing() {
        let mut c = base();
        c.turn_secret = Some("dev-turn-secret-change-me".into());
        assert!(c.check().is_err());
        c.turn_secret = None;
        assert!(c.check().is_ok());
        assert!(c.warnings().join(" ").contains("TURN_SECRET"));
    }

    #[test]
    fn test_mode_refused_on_a_public_site() {
        let mut c = base();
        c.dev_mode = true;
        assert!(c.problems().join(" ").contains("DEV_MODE"));
        for local in [
            "http://localhost:8080",
            "https://localhost",
            "http://192.168.1.20:8080",
        ] {
            c.public_url = local.into();
            assert!(c.check().is_ok(), "{local}");
        }
    }

    #[test]
    fn default_database_password_refused() {
        let mut c = base();
        c.database_url = "postgres://social:social@db:5432/social".into();
        assert!(c.problems().join(" ").contains("POSTGRES_PASSWORD"));
        assert!(!c.problems().join(" ").contains("social:social"));
        c.database_url = "postgres://db/social".into();
        assert!(c.check().is_ok());
    }

    #[test]
    fn plain_http_refused_outside_dev() {
        let mut c = base();
        c.public_url = "http://human.example".into();
        assert!(c.check().is_err());
        c.public_url = "http://localhost:8080".into();
        assert!(c.check().is_ok());
    }

    #[test]
    fn every_problem_is_listed_at_once() {
        let mut c = base();
        c.jwt_secret = "short".into();
        c.public_url = "http://human.example".into();
        let e = c.check().unwrap_err().to_string();
        assert!(e.contains("JWT_SECRET") && e.contains("PUBLIC_URL"), "{e}");
    }

    #[test]
    fn sample_sender_is_warned() {
        let mut c = base();
        c.mail_from = "Human <no-reply@example.com>".into();
        assert!(c.warnings().join(" ").contains("MAIL_FROM"));
    }

    #[test]
    fn production_config_passes_without_warnings() {
        let c = base();
        assert!(c.check().is_ok());
        assert!(c.warnings().is_empty(), "{:?}", c.warnings());
    }

    #[test]
    fn weak_secret_refused_outside_dev() {
        let mut c = base();
        c.jwt_secret = "dev-secret-change-me".into();
        assert!(c.check().is_err());
        c.dev_mode = true;
        c.public_url = "http://localhost:8080".into();
        assert!(c.check().is_ok());
    }

    #[test]
    fn plain_smtp_only_in_dev() {
        let mut c = base();
        c.smtp.as_mut().unwrap().security = "none".into();
        assert!(c.check().is_err());
        c.dev_mode = true;
        c.public_url = "http://localhost:8080".into();
        assert!(c.check().is_ok());
        c.smtp.as_mut().unwrap().security = "ssl3".into();
        assert!(c.check().is_err());
    }

    #[test]
    fn smtp_password_never_printed() {
        let c = base();
        assert!(!format!("{c:?}").contains("secret-pass"));
        assert!(!format!("{c:?}").contains(&c.jwt_secret));
    }

    #[test]
    fn missing_providers_are_warned() {
        let mut c = base();
        c.smtp = None;
        c.google_client_id = None;
        c.dev_mode = true;
        let w = c.warnings().join(" ");
        assert!(w.contains("DEV_MODE"));
        assert!(w.contains("SMTP_HOST"));
        assert!(w.contains("simulated"));
    }
}
