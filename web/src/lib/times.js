import { createContext } from "react";

/** On a watch page: { length, go }, both in seconds, so that times people write can jump there. Null elsewhere. */
export const VideoTimes = createContext(null);

const TIME = /(?:(\d{1,2}):)?(\d{1,2}):([0-5]\d)/g;

/** Splits "At 1:05 it rains" into [{ text: "At " }, { text: "1:05", at: 65 }, { text: " it rains" }]. */
export function timesIn(text, length) {
  const out = [];
  let from = 0;
  for (const m of text.matchAll(TIME)) {
    const end = m.index + m[0].length;
    // Part of something longer, such as 12:30:45:10, 1.1:20 or a verse like 3:16-17:20.
    if (/[\d:.,]$/.test(text.slice(0, m.index)) || /^(\d|:\d)/.test(text.slice(end))) continue;
    const at = (Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3]);
    if ((m[1] && Number(m[2]) > 59) || at > length) continue;
    if (m.index > from) out.push({ text: text.slice(from, m.index) });
    out.push({ text: m[0], at });
    from = end;
  }
  if (from < text.length) out.push({ text: text.slice(from) });
  return out;
}
