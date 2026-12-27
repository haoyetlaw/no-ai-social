/**
 * Sends replies typed in the Android app's notifications. Nobody sees this page: the app opens it
 * in the background (web/android/app/src/main/java/app/human/social/ReplyService.java), because the
 * keys that encrypt messages are in this site's storage.
 */
import { api } from "./lib/api";
import { sendMessage } from "./lib/chat";

const phone = window.HumanReply;

async function sendAll() {
  let me = null;
  for (let next = phone.next(); next; next = phone.next()) {
    const { chat, text } = JSON.parse(next);
    try {
      me ||= await api("/me");
      await sendMessage(me, chat, { kind: "text", body: text }, { unattended: true });
      // Whoever answers has seen it. If only this fails, the chat stays unread, which is harmless.
      await api(`/conversations/${chat}/read`, { method: "POST" }).catch(() => {});
      phone.done(true);
    } catch (e) {
      console.warn("Reply not sent:", e.message);
      phone.done(false);
    }
  }
  phone.finished();
}

if (phone) sendAll();
