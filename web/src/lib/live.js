import { api, getToken } from "./api";

/**
 * One WebSocket per tab for chat events. Reconnects with backoff.
 * Components subscribe with live.on(handler) and get every event object.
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
    this.ws?.close();
    this.ws = null;
  }

  async connect() {
    if (this.stopped || !getToken()) return;
    try {
      const { ticket } = await api("/ws/ticket", { method: "POST" });
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(`${proto}://${location.host}/api/ws?ticket=${ticket}`);
      this.ws = ws;
      ws.onopen = () => (this.retry = 0);
      ws.onmessage = (e) => {
        let ev;
        try {
          ev = JSON.parse(e.data);
        } catch {
          return;
        }
        this.handlers.forEach((h) => h(ev));
      };
      ws.onclose = () => this.schedule();
    } catch {
      this.schedule();
    }
  }

  schedule() {
    if (this.stopped) return;
    const wait = Math.min(30000, 1000 * 2 ** this.retry++);
    setTimeout(() => this.connect(), wait);
  }

  on(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}

export const live = new Live();
