/** Sending a message on to another chat. */
import { sendMessage, shouldEncrypt } from "./chat";
import { openFile, uploadSealed } from "./sealedFiles";
import { tr } from "./tr";
import { upload } from "./upload";

/** Whether a message can go to another chat. Stickers can't: they're picked again just as fast. */
export const canForward = (m) =>
  !m.deleted && !m.pending && (!m.encrypted || m.e2ee === "ok") && (["text", "gif"].includes(m.kind) || (["image", "video", "voice"].includes(m.kind) && !!m.attachment_url) || (m.kind === "post" && !!m.post));

/** Sends a message on to another chat. `key`: as in sendMessage, so trying again doesn't send it twice. */
export async function forwardMessage(me, m, convId, key) {
  const sealed = await shouldEncrypt(me, convId, { wasSealed: m.encrypted });
  const msg = { kind: m.kind, key, forwarded: true };
  if (m.kind === "gif") msg.gif_url = m.attachment_url;
  else if (m.kind === "post") msg.post_id = m.post.id;
  else msg.body = m.body;
  if (["image", "video", "voice"].includes(m.kind)) {
    // A file belongs to one message, and only that chat can open it. The other chat gets its own.
    const file = m.media ? await openFile(m) : await fetch(m.attachment_url).then((r) => {
      if (!r.ok) throw new Error(tr("This file is gone"));
      return r.blob();
    });
    if (sealed) {
      msg.file = await uploadSealed(file, m.media ? { ready: m.media, kind: m.kind } : m.kind === "voice" ? { voice: { ms: m.duration_ms } } : {});
    } else msg.media_id = (await upload(file)).id;
  }
  return sendMessage(me, convId, msg);
}
