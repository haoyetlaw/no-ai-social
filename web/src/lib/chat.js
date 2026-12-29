/** Sending messages, encrypted whenever the chat can be. */
import { api, newKey } from "./api";
import { onForget } from "./cache";
import { ask } from "../components/Dialogs";
import { allowPlain, chatKeys, checkDevice, forgetChatKeys, noteEncrypted, openedEarlier, openMessages, openReactions, plainAllowed, rememberSent, sealMessage, sealReaction, wasEncrypted } from "./e2ee";
import { retryable } from "./sending";
import { tr } from "./tr";

/**
 * Whether new messages in this chat get encrypted. If the chat was encrypted before and now
 * can't be, the person decides; it never goes back to plain text by itself.
 * unattended: nobody is there to ask, so the answer is no.
 * wasSealed: what's sent comes from an encrypted chat, so they decide even if this one never was.
 */
export async function shouldEncrypt(me, convId, { unattended, wasSealed, ...opts } = {}) {
  let keys = await chatKeys(convId, opts);
  // "Not yet" may be out of date, and what's sent now would stay readable: ask again first.
  if (!keys.end_to_end) keys = await chatKeys(convId, { maxAge: 1000 });
  // Not encrypted because of this browser: its key isn't made yet, or was removed since.
  if (!keys.end_to_end && !keys.members.find((m) => m.user_id === me.id)?.devices.length && (await checkDevice(me))) {
    keys = await chatKeys(convId, { fresh: true });
  }
  if (keys.end_to_end) {
    noteEncrypted(me.id, convId);
    return true;
  }
  const before = wasEncrypted(me.id, convId, keys);
  if (!before && (!wasSealed || plainAllowed(me.id, convId))) return false;
  const ok = !unattended && await ask(tr("Send without encryption?"), {
    body: before
      ? tr("This chat was end-to-end encrypted, but someone in it no longer has an encryption key. Without one, our server can read what you send.")
      : tr("This message is end-to-end encrypted, but the chat you're forwarding it to isn't yet. Our server can read what you send there."),
    confirm: tr("Send anyway"),
    danger: true,
  });
  if (!ok) throw new Error(tr("Not sent. This chat can't be encrypted right now"));
  allowPlain(me.id, convId);
  return false;
}

/** The parts of a message that must never leave this browser unencrypted in an encrypted chat. */
function split(msg) {
  const { kind, reply_to, body = "", gif_url, sticker, file, post_id, story, forwarded } = msg;
  return { kind, reply_to, body: body.trim(), url: gif_url || sticker?.url, media: file?.media, file_id: file?.file_id, post: post_id, story, forwarded };
}

const notReady = () => new Error(tr("Encryption isn't ready on this device. Reload and try again"));

/** Whether to seal again: someone joined, left or changed devices since we fetched the keys. */
function staleKeys(e, attempt) {
  if (e.status !== 409) return false;
  if (attempt < 3) return true;
  if (e.message === "keys_changed") throw new Error(tr("People or devices in this chat just changed. Try again"));
  return false;
}

/** What was sent without hearing back → its key, so pressing Send again after an error doesn't send it twice. */
const unheard = new Map();
onForget(() => unheard.clear());

/**
 * Sends a message. msg: { kind, body?, reply_to?, gif_url?, sticker? (a sticker object),
 * file? (from uploadSealed), media_id? (a normal upload), post_id? (a shared post),
 * story? (id of the story it answers), forwarded? (true for one from another chat) }.
 * plain: sends it another way when the chat isn't encrypted, such as as a story reply.
 * key (in msg): the same one when it's sent again, so it can't arrive twice. Without one, the same
 * words after a failed try count as that.
 * unattended: sends nothing that would need a question first.
 */
export async function sendMessage(me, convId, { key, ...msg }, opts) {
  if (key) return deliver(me, convId, key, msg, opts);
  const same = JSON.stringify([convId, msg]);
  const once = unheard.get(same) || newKey();
  unheard.set(same, once);
  try {
    const m = await deliver(me, convId, once, msg, opts);
    unheard.delete(same);
    return m;
  } catch (e) {
    if (!retryable(e)) unheard.delete(same);
    throw e;
  }
}

async function deliver(me, convId, once, msg, { plain: otherWay, unattended } = {}) {
  const path = `/conversations/${convId}/messages`;
  const plain = () => {
    if (msg.file) throw new Error(tr("This chat isn't encrypted anymore. Attach the file again"));
    const { sticker, ...rest } = msg;
    return otherWay ? otherWay(once) : api(path, { method: "POST", once, body: sticker ? { ...rest, sticker_id: sticker.id } : rest });
  };
  for (let attempt = 1; ; attempt++) {
    if (!(await shouldEncrypt(me, convId, { fresh: attempt > 1, unattended }))) {
      try {
        return await plain();
      } catch (e) {
        // It's encrypted since a moment ago, so the server didn't take it: seal it after all.
        if (!staleKeys(e, attempt)) throw e;
        forgetChatKeys(convId);
        continue;
      }
    }
    if (msg.media_id) throw new Error(tr("This chat is encrypted now. Attach the file again"));
    const parts = split(msg);
    const sealed = await sealMessage(me, convId, parts);
    if (!sealed) throw notReady();
    const body = { kind: parts.kind, reply_to: parts.reply_to, file_id: parts.file_id, body: "", ...sealed };
    try {
      const m = await api(path, { method: "POST", once, body });
      rememberSent(m, parts);
      return m;
    } catch (e) {
      if (!staleKeys(e, attempt)) throw e;
      forgetChatKeys(convId);
    }
  }
}

/** How long a message can still be changed. The server has the same rule. */
export const EDIT_MS = 15 * 60_000;
const EDITS = ["text", "image", "video"];
export const canEdit = (m) =>
  EDITS.includes(m.kind) && !m.deleted && Date.now() - new Date(m.created_at) < EDIT_MS && (!m.encrypted || m.e2ee === "ok");

/** Changes the words of a message you sent, or a caption. Returns the message as it is now, not opened yet. */
export async function editMessage(me, m, body) {
  const path = `/messages/${m.id}`;
  const convId = m.conversation_id;
  // Everything else in it stays, sealed again with the new words.
  const parts = { kind: m.kind, reply_to: m.reply_to?.id, body: body.trim(), media: m.media, story: m.sharedStory, forwarded: m.forwarded, edits: m.id };
  for (let attempt = 1; ; attempt++) {
    const on = await shouldEncrypt(me, convId, { fresh: attempt > 1 });
    const sent = on ? await sealMessage(me, convId, parts) : { body: parts.body };
    if (!sent) throw notReady();
    try {
      return await api(path, { method: "PUT", body: sent });
    } catch (e) {
      if (!staleKeys(e, attempt)) throw e;
      forgetChatKeys(convId);
    }
  }
}

/** Reacts to a message, or takes your reaction back when `emoji` is null. Returns all its reactions. */
export async function reactTo(me, m, emoji) {
  const path = `/messages/${m.id}/reaction`;
  const convId = m.conversation_id;
  const done = (r) => openReactions(me, convId, m.id, r.reactions);
  if (!emoji) return done(await api(path, { method: "DELETE" }));
  for (let attempt = 1; ; attempt++) {
    const on = await shouldEncrypt(me, convId, { fresh: attempt > 1 });
    const body = on ? await sealReaction(me, convId, m.id, emoji) : { emoji };
    if (!body) throw notReady();
    try {
      return await done(await api(path, { method: "PUT", body }));
    } catch (e) {
      if (!staleKeys(e, attempt)) throw e;
      forgetChatKeys(convId);
    }
  }
}

/** Replies or reacts to a story, encrypted when your chat with its author is. */
export async function replyToStory(me, story, username, { body, reaction }) {
  const plain = (once = true) => api(`/stories/${story.id}/reply`, { method: "POST", once, body: reaction ? { reaction } : { body } });
  let conv;
  try {
    conv = await api("/conversations", { method: "POST", body: { usernames: [username] } });
  } catch (e) {
    if (e.status === 403) return plain(); // no chat yet and they don't take new ones: the server decides
    throw e;
  }
  const msg = reaction ? { kind: "sticker", body: reaction } : { kind: "text", body };
  return sendMessage(me, conv.id, { ...msg, story: story.id }, { plain });
}

const LOOKUP = 200; // what the server takes at once

/**
 * Gets the posts and stories that encrypted messages are about. Only this browser knows which
 * they are, so it asks for them; the server answers with what this person may see.
 */
async function loadShared(me, list) {
  const about = list.filter((m) => m && !m.deleted && (m.sharedPost || m.sharedStory));
  for (let i = 0; i < about.length; i += LOOKUP) {
    const some = about.slice(i, i + LOOKUP);
    const ids = (key) => [...new Set(some.map((m) => m[key]).filter(Boolean))];
    const found = await api("/messages/shared", { method: "POST", body: { posts: ids("sharedPost"), stories: ids("sharedStory") } }).catch(() => null);
    for (const m of some) {
      if (m.sharedPost && m.kind === "post") {
        m.post = found?.posts.find((p) => p.id === m.sharedPost);
        m.postFailed = !found;
      }
      if (m.sharedStory) {
        const s = found?.stories.find((x) => x.id === m.sharedStory) || { id: m.sharedStory, unavailable: true };
        // The app says "replied to your story", so it has to be a story of whoever got the message.
        const fits = s.unavailable || (m.sender?.id === me.id ? s.author !== me.username : s.author === me.username);
        if (fits) m.story = s;
      }
    }
  }
}

/**
 * Fills in what the encrypted messages being replied to say. They can be far up the chat, and the
 * server can't put their words next to the reply as it does for readable ones.
 */
async function loadQuoted(me, list) {
  const about = list.filter((m) => m?.reply_to?.encrypted && !m.reply_to.deleted);
  const missing = [...new Set(about.filter((m) => !openedEarlier(m.reply_to.id, m.reply_to.edited_at)).map((m) => m.reply_to.id))];
  for (let i = 0; i < missing.length; i += LOOKUP) {
    const found = await api("/messages/quoted", { method: "POST", body: { ids: missing.slice(i, i + LOOKUP) } }).catch(() => null);
    if (found) await openMessages(me, found.items);
  }
  for (const m of about) {
    const said = openedEarlier(m.reply_to.id, m.reply_to.edited_at);
    if (said) m.reply_to = { ...m.reply_to, body: said.body, attachment_url: said.url, e2ee: "ok" };
  }
}

/** Opens messages for showing them in full: their content, reactions, and what they share. */
export async function openInFull(me, list) {
  await openMessages(me, list);
  await Promise.all([
    loadShared(me, list),
    loadQuoted(me, list),
    ...list.map(async (m) => {
      if (m?.reactions?.length) m.reactions = await openReactions(me, m.conversation_id, m.id, m.reactions);
    }),
  ]);
  return list;
}
