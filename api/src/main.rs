mod accounts;
mod ads;
mod auth;
mod backups;
mod config;
mod content;
mod error;
mod google;
mod guard;
mod housekeeping;
mod hub;
mod lang;
mod mailer;
mod media_links;
mod media_scrub;
mod media_small;
mod models;
mod once;
mod push;
mod ratelimit;
mod routes;
mod sealed_proof;
mod shared;
mod sign_in_alerts;
mod state;
mod subtitles;
mod validate;
mod web_push;
mod web_session;
mod words;
mod worker;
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
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer},
    set_header::SetResponseHeaderLayer,
    trace::TraceLayer,
};
use tracing_subscriber::EnvFilter;

use crate::{config::Config, hub::Hub, state::AppState};

/// Room for the largest JSON the app sends (a words post with its writing record). Routes that
/// take files, or messages sealed for many devices, set their own limit.
const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
/// How long a request may take. Uploads get longer, because the phone's connection may be slow.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(1800);
/// The database cancels a query that runs longer than this, so one slow query can't use up
/// every connection. Migrations and housekeeping have no limit.
const QUERY_TIMEOUT: &str = "20s";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // `api healthcheck` lets the container check itself without curl in the image.
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        return healthcheck();
    }
    let config = Config::from_env();
    // `api check` says what's wrong with the settings, without starting the server.
    if std::env::args().nth(1).as_deref() == Some("check") {
        return check_settings(&config).await;
    }
    // `api second-step-off <username>` lets an admin back in who lost their authenticator app.
    if std::env::args().nth(1).as_deref() == Some("second-step-off") {
        let username = std::env::args()
            .nth(2)
            .ok_or_else(|| anyhow::anyhow!("usage: api second-step-off <username>"))?;
        let db = connect_db(&config.database_url, 1, None).await?;
        return routes::second_step::off_from_server(&db, &username).await;
    }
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

    let maintenance = connect_db(&config.database_url, 3, None).await?;
    sqlx::migrate!("./migrations").run(&maintenance).await?;
    let db = connect_db(&config.database_url, 30, Some(QUERY_TIMEOUT)).await?;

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

    // A Redis that stops answering must not hold requests up.
    let redis = redis::aio::ConnectionManager::new_with_config(
        redis::Client::open(config.redis_url.as_str())?,
        redis::aio::ConnectionManagerConfig::new()
            .set_connection_timeout(Duration::from_secs(3))
            .set_response_timeout(Duration::from_secs(3))
            .set_number_of_retries(1),
    )
    .await?;
    // Calls that take longer (uploads, making samples) set their own timeout.
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(60))
        .build()?;
    let state = AppState {
        db,
        redis,
        http,
        config: Arc::new(config.clone()),
        hub: Arc::new(Hub::default()),
        links: Arc::new(media_links::Signer::new(&config.jwt_secret)),
        shared: Default::default(),
    };

    push::init();
    web_push::init(&state.db).await?;
    routes::help::report_untranslated(&state).await;
    shared::warm_up(state.clone());
    hub::spawn_listener(state.clone());
    housekeeping::spawn(AppState {
        db: maintenance,
        ..state.clone()
    });
    routes::notifications::spawn_digest(state.clone());
    routes::group_calls::spawn_sweeper(state.clone());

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
        .nest(
            "/auth",
            routes::auth::router().layer(middleware::from_fn(web_session::use_cookie)),
        )
        .route("/media-link", get(media_links::check))
        .route("/usernames/{name}", get(routes::auth::check_username))
        .merge(routes::users::router())
        .merge(routes::account::router())
        .merge(routes::export::router())
        .merge(routes::second_step::router())
        .merge(routes::posts::router())
        .merge(routes::media::router())
        .merge(routes::sealed::router())
        .merge(routes::uploads::router())
        .merge(routes::comments::router())
        .merge(routes::stories::router())
        .merge(routes::messages::router())
        .merge(routes::message_search::router())
        .merge(routes::e2ee::router())
        .merge(routes::key_backup::router())
        .merge(routes::device_links::router())
        .merge(routes::calls::router())
        .merge(routes::group_calls::router())
        .merge(push::router())
        .merge(web_push::router())
        .merge(routes::notifications::router())
        .merge(routes::gifs::router())
        .merge(routes::admin::router())
        .merge(routes::admin_tools::router())
        .merge(routes::admin_security::router())
        .merge(routes::decisions::router())
        .merge(routes::samples::router())
        .merge(routes::site::router())
        .merge(routes::stickers::router())
        .merge(routes::human::router())
        .merge(routes::badges::router())
        .merge(routes::birthday::router())
        .merge(routes::credits::router())
        .merge(routes::prompts::router())
        .merge(routes::polls::router())
        .merge(routes::numbers::router())
        .merge(routes::search::router())
        .merge(routes::series::router())
        .merge(routes::meet::router())
        .merge(routes::invites::router())
        .merge(routes::support::router())
        .merge(routes::help::router())
        .merge(ads::router())
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "Not found" }))) })
        .layer(middleware::from_fn_with_state(
            state.clone(),
            once::only_once,
        ))
        // Outside only_once, so an answer that was kept gets addresses that still work.
        .layer(middleware::from_fn_with_state(
            state.clone(),
            media_links::sign_answers,
        ));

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
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn(limit_time))
        .layer(middleware::from_fn(track_metrics))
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

async fn check_settings(config: &Config) -> anyhow::Result<()> {
    for w in config.warnings() {
        println!("warning: {w}");
    }
    config.check()?;
    if let Some(smtp) = &config.smtp {
        match mailer::test_connection(smtp).await {
            Ok(()) => println!("ok: the email provider accepted the login"),
            Err(e) => anyhow::bail!("the email provider ({}) said no: {e}", smtp.host),
        }
    }
    println!("ok: the settings are safe to start with");
    Ok(())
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

async fn limit_time(req: Request, next: Next) -> Response {
    let upload = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|t| t.starts_with("multipart/") || t == "application/octet-stream");
    let limit = if upload {
        UPLOAD_TIMEOUT
    } else {
        REQUEST_TIMEOUT
    };
    match tokio::time::timeout(limit, next.run(req)).await {
        Ok(res) => res,
        Err(_) => (
            StatusCode::GATEWAY_TIMEOUT,
            Json(json!({ "error": "That took too long. Try again in a moment" })),
        )
            .into_response(),
    }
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
async fn connect_db(
    url: &str,
    connections: u32,
    query_timeout: Option<&str>,
) -> anyhow::Result<sqlx::PgPool> {
    let mut options: PgConnectOptions = url.parse()?;
    if let Some(t) = query_timeout {
        options = options.options([("statement_timeout", t)]);
    }
    let mut last_err = None;
    for _ in 0..30 {
        match PgPoolOptions::new()
            .max_connections(connections)
            .acquire_timeout(Duration::from_secs(5))
            .connect_with(options.clone())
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
