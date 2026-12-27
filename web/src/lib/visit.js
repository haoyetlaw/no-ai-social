// Remembers when you last looked at Home, so the feed can say where the new posts end.

const GAP_MS = 30 * 60 * 1000;
const MARK = "home:mark";
const key = (user) => `home:visit:${user.id}`;

function read(user) {
  try {
    return JSON.parse(localStorage.getItem(key(user)) || "null");
  } catch {
    return null;
  }
}

/** Home showed everything up to `asOf` (the server's time). */
export function sawHome(user, asOf) {
  localStorage.setItem(key(user), JSON.stringify({ asOf, left: Date.now() }));
}

/** Still here, or just leaving. */
export function stillHere(user) {
  const last = read(user);
  if (last) sawHome(user, last.asOf);
}

/**
 * How far the feed went the last time you were here, or null on a first visit. Being away for
 * half an hour makes it a new visit; until then the answer stays the same, reloads included.
 */
export function lastVisit(user) {
  const last = read(user);
  if (last && Date.now() - last.left > GAP_MS) sessionStorage.setItem(MARK, JSON.stringify([user.id, last.asOf]));
  try {
    const [id, asOf] = JSON.parse(sessionStorage.getItem(MARK) || "[]");
    return id === user.id ? asOf : null;
  } catch {
    return null;
  }
}
