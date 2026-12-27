mod ads;
mod auth;
mod config;
mod content;
mod error;
mod google;
mod hub;
mod mailer;
mod models;
mod push;
mod ratelimit;
mod routes;
mod state;
mod validate;
mod writing;

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    extract::{DefaultBodyLimit, MatchedPath, Request, State},
    http::{header, HeaderName, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use metrics_exporter_prometheus::PrometheusBuilder;
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer},
    set_header::SetResponseHeaderLayer,
    timeout::TimeoutLayer,
    trace::TraceLayer,
};
use tracing_subscriber::EnvFilter;

use crate::{config::Config, hub::Hub, state::AppState};

const MAX_UPLOAD_BYTES: usize = 210 * 1024 * 1024;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // `api healthcheck` lets the container check itself without curl in the image.
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        return healthcheck();
    }
    let config = Config::from_env();
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "info,tower_http=info,sqlx=warn".into());
    if config.log_format == "json" {
        tracing_subscriber::fmt()
            .json()
            .with_env_filter(filter)
            .with_current_span(true)
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }
    config.check()?;
    for w in config.warnings() {
        tracing::warn!("{w}");
    }

    let metrics = PrometheusBuilder::new()
        .set_buckets(&[
            0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0,
        ])?
        .install_recorder()?;

    let db = connect_db(&config.database_url).await?;
    sqlx::migrate!("./migrations").run(&db).await?;

    // Accounts listed in ADMIN_EMAILS become admins, including ones that signed up before
    // their email was added to the list, but only once they have verified that email.
    if !config.admin_emails.is_empty() {
        let promoted = sqlx::query(
            "UPDATE users SET role = 'admin' WHERE lower(email::text) = ANY($1) AND role <> 'admin' AND email_verified_at IS NOT NULL",
        )
        .bind(&config.admin_emails)
        .execute(&db)
        .await?
        .rows_affected();
        if promoted > 0 {
            tracing::info!(
                promoted,
                "promoted accounts listed in ADMIN_EMAILS to admin"
            );
        }
    }
    tracing::info!("database migrations applied");

    let redis =
        redis::aio::ConnectionManager::new(redis::Client::open(config.redis_url.as_str())?).await?;
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(1800))
        .build()?;
    let state = AppState {
        db,
        redis,
        http,
        config: Arc::new(config.clone()),
        hub: Arc::new(Hub::default()),
    };

    push::init();
    hub::spawn_listener(state.clone());
    spawn_housekeeping(state.clone());
    routes::notifications::spawn_digest(state.clone());

    // Prometheus metrics on a separate port that is not exposed to the internet.
    let metrics_addr = std::env::var("METRICS_ADDR").unwrap_or_else(|_| "0.0.0.0:9100".into());
    let metrics_app = Router::new().route(
        "/metrics",
        get(move || std::future::ready(metrics.render())),
    );
    let metrics_listener = tokio::net::TcpListener::bind(&metrics_addr).await?;
    tokio::spawn(async move { axum::serve(metrics_listener, metrics_app).await });

    let listener = tokio::net::TcpListener::bind(&config.bind_addr).await?;
    tracing::info!("api listening on {}", config.bind_addr);
    axum::serve(listener, app(state, &config))
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    tracing::info!("api stopped");
    Ok(())
}

fn app(state: AppState, config: &Config) -> Router {
    let api = Router::new()
        .route("/health", get(health))
        .nest("/auth", routes::auth::router())
        .merge(routes::users::router())
        .merge(routes::account::router())
        .merge(routes::posts::router())
        .merge(routes::media::router())
        .merge(routes::sealed::router())
        .merge(routes::comments::router())
        .merge(routes::stories::router())
        .merge(routes::messages::router())
        .merge(routes::message_search::router())
        .merge(routes::e2ee::router())
        .merge(routes::key_backup::router())
        .merge(routes::calls::router())
        .merge(push::router())
        .merge(routes::notifications::router())
        .merge(routes::gifs::router())
        .merge(routes::admin::router())
        .merge(routes::admin_tools::router())
        .merge(routes::admin_security::router())
        .merge(routes::samples::router())
        .merge(routes::site::router())
        .merge(routes::stickers::router())
        .merge(routes::human::router())
        .merge(routes::badges::router())
        .merge(routes::credits::router())
        .merge(routes::prompts::router())
        .merge(routes::polls::router())
        .merge(routes::meet::router())
        .merge(routes::support::router())
        .merge(routes::help::router())
        .merge(ads::router())
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))) });

    let cors = if config.cors_origins.is_empty() {
        CorsLayer::new() // same-origin only: nginx serves the web app and the API from one host
    } else {
        let origins: Vec<HeaderValue> = config
            .cors_origins
            .iter()
            .filter_map(|o| o.parse().ok())
            .collect();
        CorsLayer::new()
            .allow_origin(AllowOrigin::list(origins))
            .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
            .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE])
    };
    let request_id = HeaderName::from_static("x-request-id");

    Router::new()
        .nest("/api", api)
        .layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES))
        .layer(middleware::from_fn(track_metrics))
        .layer(TimeoutLayer::with_status_code(StatusCode::GATEWAY_TIMEOUT, Duration::from_secs(1800)))
        .layer(cors)
        .layer(SetResponseHeaderLayer::overriding(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff")))
        .layer(SetResponseHeaderLayer::if_not_present(header::CACHE_CONTROL, HeaderValue::from_static("no-store")))
        .layer(PropagateRequestIdLayer::new(request_id.clone()))
        .layer(TraceLayer::new_for_http().make_span_with(|req: &Request| {
            let id = req.headers().get("x-request-id").and_then(|v| v.to_str().ok()).unwrap_or("");
            // The path only, never the query string, which can hold secrets.
            tracing::info_span!("request", method = %req.method(), path = %req.uri().path(), request_id = %id)
        }))
        .layer(SetRequestIdLayer::new(request_id, MakeRequestUuid))
        .with_state(state)
}

fn healthcheck() -> anyhow::Result<()> {
    use std::io::{Read, Write};
    let port = std::env::var("BIND_ADDR")
        .ok()
        .and_then(|a| a.rsplit(':').next().map(String::from))
        .unwrap_or_else(|| "8000".into());
    let mut s = std::net::TcpStream::connect(format!("127.0.0.1:{port}"))?;
    s.set_read_timeout(Some(Duration::from_secs(3)))?;
    s.write_all(b"GET /api/health HTTP/1.0\r\nHost: localhost\r\n\r\n")?;
    let mut buf = String::new();
    s.read_to_string(&mut buf)?;
    if buf.starts_with("HTTP/1.0 200") || buf.starts_with("HTTP/1.1 200") {
        Ok(())
    } else {
        anyhow::bail!("unhealthy: {}", buf.lines().next().unwrap_or(""))
    }
}

/// Ready when the database and Redis answer.
async fn health(State(s): State<AppState>) -> Response {
    let db_ok = sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&s.db)
        .await
        .is_ok();
    let mut r = s.redis.clone();
    let redis_ok = redis::cmd("PING")
        .query_async::<String>(&mut r)
        .await
        .is_ok();
    let status = if db_ok && redis_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(json!({ "ok": db_ok && redis_ok, "database": db_ok, "redis": redis_ok })),
    )
        .into_response()
}

async fn track_metrics(req: Request, next: Next) -> Response {
    let start = Instant::now();
    let path = req
        .extensions()
        .get::<MatchedPath>()
        .map(|p| p.as_str().to_string())
        .unwrap_or_else(|| "unmatched".into());
    let method = req.method().to_string();
    let res = next.run(req).await;
    let labels = [
        ("method", method),
        ("path", path),
        ("status", res.status().as_u16().to_string()),
    ];
    metrics::counter!("http_requests_total", &labels).increment(1);
    metrics::histogram!("http_request_duration_seconds", &labels)
        .record(start.elapsed().as_secs_f64());
    res
}

/// Hourly cleanup of old sessions and of uploads nobody used.
fn spawn_housekeeping(s: AppState) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(3600));
        loop {
            tick.tick().await;
            let sessions = sqlx::query(
                "DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < now() - interval '30 days') \
                 OR last_seen < now() - interval '60 days'",
            )
            .execute(&s.db)
            .await;
            let orphans = sqlx::query(
                "DELETE FROM media m WHERE m.created_at < now() - interval '2 days' \
                 AND NOT EXISTS (SELECT 1 FROM post_media WHERE media_id = m.id) \
                 AND NOT EXISTS (SELECT 1 FROM stories WHERE media_id = m.id) \
                 AND NOT EXISTS (SELECT 1 FROM comments WHERE media_id = m.id) \
                 AND NOT EXISTS (SELECT 1 FROM messages WHERE media_id = m.id) \
                 AND NOT EXISTS (SELECT 1 FROM support_messages WHERE media_id = m.id) \
                 AND NOT EXISTS (SELECT 1 FROM reports WHERE media_id = m.id)",
            )
            .execute(&s.db)
            .await;
            if let Err(e) = routes::sealed::sweep(&s).await {
                tracing::warn!("deleting unused encrypted files failed: {e}");
            }
            if let Err(e) = routes::support::close_stale(&s).await {
                tracing::warn!("closing old support tickets failed: {e}");
            }
            match (sessions, orphans) {
                (Ok(a), Ok(b)) => tracing::info!(
                    sessions = a.rows_affected(),
                    media = b.rows_affected(),
                    "housekeeping done"
                ),
                (a, b) => tracing::warn!("housekeeping failed: {:?} {:?}", a.err(), b.err()),
            }
        }
    });
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
    tracing::info!("shutting down");
}

/// Postgres can take a few seconds to accept connections when the stack starts.
async fn connect_db(url: &str) -> anyhow::Result<sqlx::PgPool> {
    let mut last_err = None;
    for _ in 0..30 {
        match PgPoolOptions::new()
            .max_connections(30)
            .acquire_timeout(Duration::from_secs(5))
            .connect(url)
            .await
        {
            Ok(pool) => return Ok(pool),
            Err(e) => {
                tracing::info!("waiting for database: {e}");
                last_err = Some(e);
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
    Err(last_err.unwrap().into())
}
