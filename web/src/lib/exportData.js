// "Download your data" puts one file together here rather than on the server, because messages
// in encrypted chats can only be read on this device.
import { api } from "./api";
import { openMessages } from "./e2ee";

function readable(m) {
  const out = { sent_at: m.created_at, from: m.sender?.username ?? null, kind: m.kind };
  if (m.body) out.text = m.body;
  if (m.e2ee === "failed") out.note = m.e2eeNote;
  if (m.media) out.note = "This file is encrypted. Open the chat in the app to save it.";
  else if (m.attachment_url) out.file = m.attachment_url;
  if (m.post) out.post = { id: m.post.id, by: m.post.author.username, caption: m.post.caption };
  if (m.story) out.story = m.story.id;
  if (m.reply_to) out.reply_to = m.reply_to.id;
  if (m.reactions?.length) out.reactions = m.reactions.map((r) => ({ from: r.username, emoji: r.emoji }));
  return { id: m.id, ...out };
}

/** Everything you've shared, as one object. `onProgress(done, total)` counts chats. */
export async function collectData(user, onProgress) {
  const data = await api("/me/export");
  for (const [i, chat] of data.chats.entries()) {
    onProgress?.(i, data.chats.length);
    const messages = [];
    let before = "";
    do {
      const page = await api(`/me/export/chats/${chat.id}?before=${before}`);
      const kept = page.items.filter((m) => !m.deleted);
      await openMessages(user, kept);
      messages.push(...kept.map(readable));
      before = page.next_cursor;
    } while (before);
    chat.messages = messages.reverse();
  }
  return data;
}
