/** Sending messages, encrypted whenever the chat can be. */
import { api } from "./api";
import { ask } from "../components/Dialogs";
import { allowPlain, chatKeys, forgetChatKeys, noteEncrypted, rememberSent, sealMessage, wasEncrypted } from "./e2ee";
import { tr } from "./tr";

/**
 * Whether new messages in this chat get encrypted. If the chat was encrypted before and now
 * can't be, the person decides; it never goes back to plain text by itself.
 * unattended: nobody is there to ask, so the answer is no.
 */
export async function shouldEncrypt(me, convId, { unattended, ...opts } = {}) {
  const keys = await chatKeys(convId, opts);
  if (keys.end_to_end) {
    noteEncrypted(me.id, convId);
    return true;
  }
  if (!wasEncrypted(me.id, convId)) return false;
  const ok = !unattended && await ask(tr("Send without encryption?"), {
    body: tr("This chat was end-to-end encrypted, but someone in it no longer has an encryption key. Without one, our server can read what you send."),
    confirm: tr("Send anyway"),
    danger: true,
  });
  if (!ok) throw new Error(tr("Not sent. This chat can't be encrypted right now"));
  allowPlain(me.id, convId);
  return false;
}

/** The parts of a message that must never leave this browser unencrypted in an encrypted chat. */
function split(msg) {
  const { kind, reply_to, body = "", gif_url, sticker, file } = msg;
  return { kind, reply_to, body: body.trim(), url: gif_url || sticker?.url, media: file?.media, file_id: file?.file_id };
}

/**
 * Sends a message. msg: { kind, body?, reply_to?, gif_url?, sticker? (a sticker object),
 * file? (from uploadSealed), media_id? (a normal upload) }.
 * `to` sends it somewhere else than the chat itself, such as as a story reply.
 * unattended: sends nothing that would need a question first.
 */
export async function sendMessage(me, convId, msg, { to, unattended } = {}) {
  const path = `/conversations/${convId}/messages`;
  const plain = () => {
    if (msg.file) throw new Error(tr("This chat isn't encrypted anymore. Attach the file again"));
    const { sticker, ...rest } = msg;
    return to ? to.plain() : api(path, { method: "POST", body: sticker ? { ...rest, sticker_id: sticker.id } : rest });
  };
  for (let attempt = 1; ; attempt++) {
    if (!(await shouldEncrypt(me, convId, { fresh: attempt > 1, unattended }))) return plain();
    if (msg.media_id) throw new Error(tr("This chat is encrypted now. Attach the file again"));
    const parts = split(msg);
    const sealed = await sealMessage(me, convId, parts);
    if (!sealed) throw new Error(tr("Encryption isn't ready on this device. Reload and try again"));
    const body = { kind: parts.kind, reply_to: parts.reply_to, file_id: parts.file_id, body: "", ...sealed };
    try {
      const m = to ? await to.sealed(body) : await api(path, { method: "POST", body });
      rememberSent(m.id, parts);
      return m;
    } catch (e) {
      // Someone joined, left or changed devices since we fetched the keys: seal again.
      if (e.status !== 409 || attempt >= 3) throw e.message === "keys_changed" ? new Error(tr("People or devices in this chat just changed. Try again")) : e;
      forgetChatKeys(convId);
    }
  }
}

/** Replies or reacts to a story, encrypted when your chat with its author is. */
export async function replyToStory(me, story, username, { body, reaction }) {
  const path = `/stories/${story.id}/reply`;
  const plain = () => api(path, { method: "POST", body: reaction ? { reaction } : { body } });
  let conv;
  try {
    conv = await api("/conversations", { method: "POST", body: { usernames: [username] } });
  } catch (e) {
    if (e.status === 403) return plain(); // no chat yet and they don't take new ones: the server decides
    throw e;
  }
  const msg = reaction ? { kind: "sticker", body: reaction } : { kind: "text", body };
  return sendMessage(me, conv.id, msg, { to: { plain, sealed: (message) => api(path, { method: "POST", body: { message } }) } });
}
