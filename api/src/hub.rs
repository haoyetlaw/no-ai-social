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

/// Events waiting for one connection. A phone that stopped reading is cut off when its queue
/// is full, instead of piling up memory here; the app reconnects and loads what it missed.
const QUEUE: usize = 256;
/// Open connections per person: a few devices with a few tabs each. The oldest one makes room.
const MAX_CONNS: usize = 20;

struct Conn {
    id: u64,
    /// The login session that opened it, so signing out closes it.
    session: Uuid,
    tx: mpsc::Sender<String>,
}

#[derive(Default)]
pub struct Hub {
    conns: RwLock<HashMap<Uuid, Vec<Conn>>>,
    next_id: AtomicU64,
}

/// Which of a person's sign-ins ended.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Ended {
    All,
    AllExcept(Uuid),
    Only(Uuid),
}

impl Ended {
    fn covers(&self, session: Uuid) -> bool {
        match self {
            Ended::All => true,
            Ended::AllExcept(keep) => session != *keep,
            Ended::Only(gone) => session == *gone,
        }
    }

    fn encode(&self) -> String {
        match self {
            Ended::All => "all".into(),
            Ended::AllExcept(s) => format!("except:{s}"),
            Ended::Only(s) => format!("only:{s}"),
        }
    }

    fn decode(v: &str) -> Option<Self> {
        match v.split_once(':') {
            None if v == "all" => Some(Ended::All),
            Some(("except", s)) => s.parse().ok().map(Ended::AllExcept),
            Some(("only", s)) => s.parse().ok().map(Ended::Only),
            _ => None,
        }
    }
}

impl Hub {
    pub async fn register(&self, user: Uuid, session: Uuid) -> (u64, mpsc::Receiver<String>) {
        let (tx, rx) = mpsc::channel(QUEUE);
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut map = self.conns.write().await;
        let list = map.entry(user).or_default();
        if list.len() >= MAX_CONNS {
            list.remove(0);
        }
        list.push(Conn { id, session, tx });
        (id, rx)
    }

    pub async fn unregister(&self, user: Uuid, conn: u64) {
        self.keep(user, |c| c.id != conn).await;
    }

    /// Dropping a connection's sender ends its socket loop, which closes the socket.
    async fn keep(&self, user: Uuid, f: impl Fn(&Conn) -> bool) {
        let mut map = self.conns.write().await;
        if let Some(list) = map.get_mut(&user) {
            list.retain(f);
            if list.is_empty() {
                map.remove(&user);
            }
        }
    }

    async fn deliver_local(&self, user: Uuid, payload: &str) {
        let mut stuck = vec![];
        if let Some(list) = self.conns.read().await.get(&user) {
            for c in list {
                if c.tx.try_send(payload.to_string()).is_err() {
                    stuck.push(c.id);
                }
            }
        }
        if !stuck.is_empty() {
            self.keep(user, |c| !stuck.contains(&c.id)).await;
        }
    }

    async fn close_local(&self, user: Uuid, ended: Ended) {
        self.keep(user, |c| !ended.covers(c.session)).await;
    }

    pub async fn connected_count(&self) -> usize {
        self.conns.read().await.values().map(|v| v.len()).sum()
    }
}

/// Sends an event to every listed user, wherever they are connected.
pub async fn publish(s: &AppState, users: &[Uuid], event: &serde_json::Value) {
    if users.is_empty() {
        return;
    }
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

/// Closes a person's live connections after their sessions were revoked. Call it once the
/// change is committed. If the message is lost, the socket's own regular check ends it.
pub async fn close(s: &AppState, user: Uuid, ended: Ended) {
    s.hub.close_local(user, ended).await;
    let mut r = s.redis.clone();
    if let Err(e) = redis::cmd("PUBLISH")
        .arg(format!("session:{user}"))
        .arg(ended.encode())
        .query_async::<()>(&mut r)
        .await
    {
        tracing::warn!("closing live connections failed: {e}");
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
    pubsub.psubscribe(&["user:*", "session:*"]).await?;
    tracing::info!("chat listener subscribed");
    let mut stream = pubsub.on_message();
    while let Some(msg) = stream.next().await {
        let channel = msg.get_channel_name();
        let Some((kind, user)) = channel
            .split_once(':')
            .and_then(|(k, u)| Some((k, u.parse::<Uuid>().ok()?)))
        else {
            continue;
        };
        let payload: String = msg.get_payload().unwrap_or_default();
        if kind == "session" {
            if let Some(ended) = Ended::decode(&payload) {
                s.hub.close_local(user, ended).await;
            }
        } else {
            s.hub.deliver_local(user, &payload).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ended_round_trips() {
        let id = Uuid::new_v4();
        for e in [Ended::All, Ended::AllExcept(id), Ended::Only(id)] {
            assert_eq!(Ended::decode(&e.encode()), Some(e));
        }
        assert_eq!(Ended::decode("only:nonsense"), None);
        assert_eq!(Ended::decode(""), None);
    }

    #[tokio::test]
    async fn signing_out_closes_only_that_session() {
        let hub = Hub::default();
        let (user, a, b) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let (_, mut rx_a) = hub.register(user, a).await;
        let (_, mut rx_b) = hub.register(user, b).await;
        hub.close_local(user, Ended::Only(a)).await;
        assert_eq!(rx_a.recv().await, None);
        hub.deliver_local(user, "hi").await;
        assert_eq!(rx_b.recv().await.as_deref(), Some("hi"));
        hub.close_local(user, Ended::AllExcept(b)).await;
        assert_eq!(hub.connected_count().await, 1);
        hub.close_local(user, Ended::All).await;
        assert_eq!(rx_b.recv().await, None);
        assert_eq!(hub.connected_count().await, 0);
    }

    #[tokio::test]
    async fn a_stuck_connection_is_cut_off() {
        let hub = Hub::default();
        let user = Uuid::new_v4();
        let (_, _rx) = hub.register(user, Uuid::new_v4()).await;
        for _ in 0..QUEUE {
            hub.deliver_local(user, "x").await;
        }
        assert_eq!(hub.connected_count().await, 1);
        hub.deliver_local(user, "x").await;
        assert_eq!(hub.connected_count().await, 0);
    }

    #[tokio::test]
    async fn the_oldest_connection_makes_room() {
        let hub = Hub::default();
        let user = Uuid::new_v4();
        let (_, mut first) = hub.register(user, Uuid::new_v4()).await;
        let mut rest = vec![];
        for _ in 0..MAX_CONNS {
            rest.push(hub.register(user, Uuid::new_v4()).await);
        }
        assert_eq!(first.recv().await, None);
        assert_eq!(hub.connected_count().await, MAX_CONNS);
    }
}
