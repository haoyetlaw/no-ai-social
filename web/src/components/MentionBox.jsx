import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { useDebounced } from "../lib/hooks";
import { composing } from "../lib/keys";
import { useEscape } from "../lib/layers";
import { trn } from "../lib/tr";
import Avatar from "./Avatar";

/** The name being typed right before the cursor: "@an" → "an". The same characters as in lib/links.js. */
const TYPING = /(?:^|[^A-Za-z0-9_.])@([A-Za-z0-9_.]{1,30})$/;
const MOST = 5;

/**
 * A text box that grows with the words and suggests people after an @. `near`: people to suggest
 * first, such as whoever is in the conversation, or with `only`, nobody else. `onChange` gets the words. The rest goes to the box.
 */
export default function MentionBox({ value, onChange, onKeyDown, near = [], only = false, ref, ...rest }) {
  const own = useRef(null);
  const box = ref || own;
  const id = useId();
  const [typing, setTyping] = useState(null); // what comes after the @
  const [found, setFound] = useState({ term: "", people: [] });
  const [at, setAt] = useState(0);
  const cursor = useRef(null);
  const term = useDebounced(typing || "", 200);

  useEffect(() => {
    if (!term || only) return;
    let live = true;
    api(`/search/users?q=${encodeURIComponent(term)}`).then((people) => live && setFound({ term, people: people.filter((p) => !p.similar) })).catch(() => {});
    return () => (live = false);
  }, [term, only]);

  const people = useMemo(() => {
    if (!typing) return [];
    const start = typing.toLowerCase();
    const fits = (u) => u.username.toLowerCase().startsWith(start) || (u.display_name || "").toLowerCase().startsWith(start);
    // The last answer still helps while the next one is on its way.
    const all = [...near.filter(fits), ...found.people.filter((u) => found.term === typing || fits(u))];
    return [...new Map(all.map((u) => [u.id, u])).values()].filter((u) => u.username.toLowerCase() !== start).slice(0, MOST);
  }, [typing, found, near]);
  const open = people.length > 0;
  const chosen = Math.min(at, people.length - 1);

  const look = (el) => {
    const next = el.selectionStart === el.selectionEnd ? TYPING.exec(el.value.slice(0, el.selectionStart))?.[1] || null : null;
    if (next !== typing) setAt(0);
    setTyping(next);
  };
  const pick = (u) => {
    const end = box.current.selectionStart;
    const start = end - typing.length;
    const after = value.slice(end);
    const put = `${u.username}${/^\s/.test(after) ? "" : " "}`;
    cursor.current = start + put.length;
    onChange(value.slice(0, start) + put + after);
    setTyping(null);
    box.current.focus();
  };
  useLayoutEffect(() => {
    if (cursor.current === null) return;
    box.current.setSelectionRange(cursor.current, cursor.current);
    cursor.current = null;
  }, [value, box]);
  useEscape(() => setTyping(null), open);

  const keys = (e) => {
    if (open && !composing(e)) {
      const by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (by) {
        e.preventDefault();
        return setAt((chosen + by + people.length) % people.length);
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        return pick(people[chosen]);
      }
      if (e.key === "Escape") return;
    }
    onKeyDown?.(e);
  };

  return (
    <div className="mention-box">
      <textarea
        rows={1}
        {...rest}
        ref={box}
        value={value}
        onChange={(e) => { onChange(e.target.value); look(e.target); }}
        onSelect={(e) => look(e.target)}
        onBlur={() => setTyping(null)}
        onKeyDown={keys}
        aria-autocomplete="list"
        aria-controls={open ? id : undefined}
        aria-activedescendant={open ? `${id}-${chosen}` : undefined}
      />
      <span className="sr-only" role="status">{open ? trn(people.length, "{n} person to mention", "{n} people to mention") : ""}</span>
      {open && (
        <div className="mention-list" role="listbox" id={id}>
          {people.map((u, i) => (
            <div
              key={u.id}
              id={`${id}-${i}`}
              role="option"
              aria-selected={i === chosen}
              className={i === chosen ? "mention-pick on" : "mention-pick"}
              // Before the box loses the focus, and with it the list.
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => pick(u)}
            >
              <Avatar user={u} size={28} />
              <span className="mention-name"><b>{u.username}</b> <span className="muted">{u.display_name}</span></span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
