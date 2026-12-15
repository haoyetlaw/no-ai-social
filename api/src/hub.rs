//! Real-time delivery for chat. Each API instance keeps its own open WebSockets and
//! listens on Redis, so a message sent through one instance reaches people connected
//! to any other.
use std::{
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};

use futures::StreamExt;
use tokio::sync::{mpsc, RwLock};
use uuid::Uuid;

use crate::state::AppState;

/// Open connections of one user: (connection id, sender).
type Conns = Vec<(u64, mpsc::UnboundedSender<String>)>;

#[derive(Default)]
pub struct Hub {
    conns: RwLock<HashMap<Uuid, Conns>>,
    next_id: AtomicU64,
}

impl Hub {
    pub async fn register(&self, user: Uuid) -> (u64, mpsc::UnboundedReceiver<String>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.conns
            .write()
            .await
            .entry(user)
            .or_default()
            .push((id, tx));
        (id, rx)
    }

    pub async fn unregister(&self, user: Uuid, conn: u64) {
        let mut map = self.conns.write().await;
        if let Some(list) = map.get_mut(&user) {
            list.retain(|(id, _)| *id != conn);
            if list.is_empty() {
                map.remove(&user);
            }
        }
    }

    async fn deliver_local(&self, user: Uuid, payload: &str) {
        if let Some(list) = self.conns.read().await.get(&user) {
            for (_, tx) in list {
                let _ = tx.send(payload.to_string());
            }
        }
    }

    pub async fn connected_count(&self) -> usize {
        self.conns.read().await.values().map(|v| v.len()).sum()
    }
}

/// Sends an event to every listed user, wherever they are connected.
pub async fn publish(s: &AppState, users: &[Uuid], event: &serde_json::Value) {
    let payload = event.to_string();
    let mut r = s.redis.clone();
    let mut pipe = redis::pipe();
    for u in users {
        pipe.publish(format!("user:{u}"), &payload).ignore();
    }
    if let Err(e) = pipe.query_async::<()>(&mut r).await {
        tracing::warn!("publish failed: {e}");
    }
}

/// Listens to Redis for events and hands them to local connections. Reconnects on failure.
pub fn spawn_listener(s: AppState) {
    tokio::spawn(async move {
        loop {
            match listen(&s).await {
                Ok(()) => tracing::warn!("chat listener stopped; restarting"),
                Err(e) => tracing::warn!("chat listener error: {e}; restarting"),
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    });
}

async fn listen(s: &AppState) -> anyhow::Result<()> {
    let client = redis::Client::open(s.config.redis_url.as_str())?;
    let mut pubsub = client.get_async_pubsub().await?;
    pubsub.psubscribe("user:*").await?;
    tracing::info!("chat listener subscribed");
    let mut stream = pubsub.on_message();
    while let Some(msg) = stream.next().await {
        let channel = msg.get_channel_name().to_string();
        let Some(user) = channel
            .strip_prefix("user:")
            .and_then(|u| u.parse::<Uuid>().ok())
        else {
            continue;
        };
        let payload: String = msg.get_payload().unwrap_or_default();
        s.hub.deliver_local(user, &payload).await;
    }
    Ok(())
}
