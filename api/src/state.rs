use std::sync::Arc;

use redis::aio::ConnectionManager;
use sqlx::PgPool;

use crate::{config::Config, hub::Hub, media_links::Signer, shared::Shared};

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub redis: ConnectionManager,
    pub http: reqwest::Client,
    pub config: Arc<Config>,
    pub hub: Arc<Hub>,
    /// Signs the addresses of photos and videos.
    pub links: Arc<Signer>,
    /// Answers kept for a moment because they're the same for everyone.
    pub shared: Arc<Shared>,
}
