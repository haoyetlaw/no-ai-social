import { api, hasSession } from "./api";
import { isHandheld, isWeb } from "./device";

/** This tab's id. Signaling is addressed to one tab, not every tab of a person. */
export const clientId = (crypto.randomUUID?.() || `${Date.now()}-${Math.random()}`).replace(/[^a-zA-Z0-9-]/g, "").slice(0, 64);

/**
 * One WebSocket per tab for chat events. Reconnects with backoff.
 * Components subscribe with live.on(handler) and get every event object. Each time the
 * connection is up, also the first time, they get { type: "reconnected" }: anything sent
 * before that was missed, so they fetch what they show again. (The first time matters because
 * a page usually has its data before the connection is ready.) While it's down, they get
 * { type: "lost" } after each failed try.
 */
class Live {
  handlers = new Set();
  ws = null;
  retry = 0;
  stopped = true;

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.gen = (this.gen || 0) + 1;
    this.ws?.close();
    this.ws = null;
  }

  async connect() {
    if (this.stopped || !hasSession()) return;
    // A stop (or another connect) while we wait for the ticket makes this attempt stale,
    // so we never end up with two sockets delivering every event twice.
    const gen = (this.gen = (this.gen || 0) + 1);
    try {
      const { ticket } = await api("/ws/ticket", { method: "POST" });
      if (gen !== this.gen || this.stopped) return;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${location.host}/api/ws?ticket=${ticket}&client=${clientId}`);
      this.ws = ws;
      ws.onopen = () => (this.retry = 0);
      ws.onmessage = (e) => {
        let ev;
        try {
          ev = JSON.parse(e.data);
        } catch {
          return;
        }
        if (ev.type === "hello") ev = { type: "reconnected" };
        this.tell(ev);
      };
      ws.onclose = () => gen === this.gen && this.schedule();
    } catch {
      if (gen === this.gen) this.schedule();
    }
  }

  tell(ev) {
    this.handlers.forEach((h) => h(ev));
  }

  schedule() {
    if (this.stopped) return;
    this.tell({ type: "lost" });
    // Up to half again as long, at random: after a restart, everyone would otherwise come back at once.
    const wait = Math.min(30000, 1000 * 2 ** this.retry++) * (1 + Math.random() / 2);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), wait);
  }

  /** Reconnects right away, for when the phone wakes the app and the old socket may be dead. */
  wake() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.retry = 0;
    const old = this.ws;
    this.connect();
    old?.close();
  }

  on(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}

export const live = new Live();

// Phones cut the connection of a page in the background without telling it, so what came in
// meanwhile would stay missing. (The Android app does this through native.js.)
let left = 0;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) left = Date.now();
  else if (isWeb && isHandheld && left && Date.now() - left > 15000) live.wake();
});
window.addEventListener("online", () => live.wake());
