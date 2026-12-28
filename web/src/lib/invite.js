// An invite link opened before signing up is kept here until the account exists. The new
// person and whoever invited them then follow each other (api/src/routes/invites.rs).

import { api } from "./api";

const KEY = "human:invite";
const KEEP_MS = 7 * 86400000;

export function rememberInvite(code) {
  localStorage.setItem(KEY, JSON.stringify({ code, at: Date.now() }));
}

/** Uses up the kept invite, if any. Returns { from, waiting } once you follow them, else null. `waiting`: they asked to follow you back. */
export async function redeemInvite() {
  let kept;
  try {
    kept = JSON.parse(localStorage.getItem(KEY));
  } catch {
    // Not ours, or damaged: same as none.
  }
  localStorage.removeItem(KEY);
  if (!kept?.code || Date.now() - kept.at > KEEP_MS) return null;
  try {
    const r = await api(`/invites/${encodeURIComponent(kept.code)}`, { method: "POST" });
    return r.connected ? r : null;
  } catch {
    // The link was replaced since. Signing up goes on without it.
    return null;
  }
}
