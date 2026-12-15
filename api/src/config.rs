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

impl Config {
    /// Refuses unsafe settings outside dev mode.
    pub fn check(&self) -> anyhow::Result<()> {
        if !self.dev_mode && (self.jwt_secret.len() < 32 || self.jwt_secret.contains("change-me")) {
            anyhow::bail!(
                "JWT_SECRET must be a random string of at least 32 characters when DEV_MODE is off"
            );
        }
        if let Some(smtp) = &self.smtp {
            if !["starttls", "tls", "none"].contains(&smtp.security.as_str()) {
                anyhow::bail!("SMTP_SECURITY must be starttls, tls or none");
            }
            if smtp.security == "none" && !self.dev_mode {
                anyhow::bail!("SMTP_SECURITY=none sends passwords in the clear; use it only with DEV_MODE=true");
            }
        }
        Ok(())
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
                "PUBLIC_URL isn't https: links in emails and sign-in cookies travel unencrypted."
                    .into(),
            );
        }
        if self.admin_emails.is_empty() {
            w.push("ADMIN_EMAILS is empty: nobody new can become an admin from the config.".into());
        }
        match &self.turn_secret {
            None => w.push("TURN_SECRET is empty: calls only connect when both people can reach each other directly, which fails on many mobile and office networks.".into()),
            Some(t) if !self.dev_mode && (t.len() < 32 || t.contains("change-me")) => w.push(
                "TURN_SECRET is weak: anyone who guesses it can relay traffic through your TURN server. Use a random string of at least 32 characters.".into(),
            ),
            _ => {}
        }
        w
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Config {
        Config {
            database_url: String::new(),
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
        }
    }

    #[test]
    fn host_is_taken_from_public_url() {
        assert_eq!(host_of("https://human.example:8443/x"), "human.example");
        assert_eq!(host_of("http://localhost:8080"), "localhost");
        assert_eq!(host_of("http://[::1]:8080"), "[::1]");
    }

    #[test]
    fn weak_turn_secret_is_warned() {
        let mut c = base();
        c.turn_secret = Some("dev-turn-secret-change-me".into());
        assert!(c.warnings().join(" ").contains("TURN_SECRET"));
        c.turn_secret = None;
        assert!(c.warnings().join(" ").contains("TURN_SECRET"));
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
        assert!(c.check().is_ok());
    }

    #[test]
    fn plain_smtp_only_in_dev() {
        let mut c = base();
        c.smtp.as_mut().unwrap().security = "none".into();
        assert!(c.check().is_err());
        c.dev_mode = true;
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
