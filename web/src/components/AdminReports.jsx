import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { safeUrl } from "../lib/e2ee";
import { useAuth } from "../lib/auth";
import { timeAgo } from "../lib/format";
import { day, REASON_LABEL } from "../lib/moderation";
import { toast } from "../lib/toast";
import { locale } from "../lib/tr";
import Avatar from "./Avatar";
import BulkBar, { bulk, useSelection } from "./BulkBar";
import Decide from "./Decide";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import { SealedPhoto, SealedVideo, SealedVoice } from "./SealedMedia";

const TYPE_LABEL = { post: "Post", comment: "Comment", story: "Story", series: "Series", message: "Message", user: "Account" };
const STATE_LABEL = { removed: "Not visible any more", banned: "Banned" };
/** Who could see it, when that isn't everyone who can see the account. */
const AUDIENCE_LABEL = { close_friends: "Close friends only", hidden: "Hidden on the post", adults_only: "Adults only" };
/** What the server can undo, by the action that did it. */
const UNDO = { dismiss: "reopen", remove: "undo", adults_only: "undo" };
const PAGE = 30;

function targetLink(r) {
  if (!r.can_open) return null; // the card has all of it
  if (r.target_type === "post") return [`/p/${r.target_id}`, "Open post"];
  if (r.target_type === "series") return [`/series/${r.target_id}`, "Open series"];
  if (r.target_type === "comment" && r.post_id) return [`/p/${r.post_id}`, "Open the post it's on"];
  return r.target_owner ? [`/${r.target_owner}`, "Open profile"] : null;
}

/** What people reported, one card for each post, comment, story, series, message or account. */
export default function Reports({ onChanged }) {
  const [status, setStatus] = useState("open");
  const [f, setF] = useState({ type: "", reason: "", sort: "" });
  const [list, setList] = useState(null);
  const [more, setMore] = useState(false);
  const picked = useSelection();
  const { clear } = picked;
  const [deciding, setDeciding] = useState(null); // reports to warn, suspend or ban for
  const { user: me } = useAuth();
  const page = useCallback((offset) => api(`/admin/reports?${new URLSearchParams({ status, ...f, offset })}`), [status, f]);
  const asked = useRef(0);
  const load = useCallback(() => {
    const turn = ++asked.current;
    return page(0)
      .then((r) => {
        if (turn !== asked.current) return; // the filters changed meanwhile
        setList(r);
        setMore(r.length === PAGE);
      })
      .catch((e) => toast(e.message));
  }, [page]);
  useEffect(() => {
    setList(null);
    clear();
    load();
  }, [load, clear]);
  const loadMore = async () => {
    try {
      const r = await page(list.length);
      setList((old) => [...old, ...r.filter((x) => !old.some((y) => y.id === x.id))]);
      setMore(r.length === PAGE);
    } catch (e) {
      toast(e.message);
    }
  };

  const chosen = (list || []).filter((r) => picked.has(r.id));
  const act = async (rows, action, note, more) => {
    const one = rows.length === 1 && rows[0];
    if (action === "remove" && !one && !(await ask(`Remove ${rows.length} things?`, { body: "They disappear for everyone, and their authors are told why.", confirm: "Remove", danger: true }))) return;
    const said = { dismiss: "Dismissed", remove: "Removed", adults_only: "Only for adults now", warn: "Warned", suspend: "Suspended", ban: "Banned", reopen: "Back in the queue", undo: "Undone, and back in the queue" }[action];
    const done = await bulk("/admin/reports/bulk", { ids: rows.map((r) => r.id), action, note, ...more }, {
      said,
      undo: rows.some((r) => action === "remove" && r.target_type === "message") ? undefined : UNDO[action],
      names: (id) => {
        const r = rows.find((x) => x.id === id);
        return `${TYPE_LABEL[r?.target_type]} by @${r?.target_owner || "deleted"}`;
      },
      onDone: () => {
        load();
        onChanged?.();
      },
    });
    if (done) clear();
  };

  const select = (key, label, options) => (
    <select value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} aria-label={label}>
      {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
    </select>
  );
  const filtered = f.type || f.reason;
  return (
    <>
      <div className="row gap wrap admin-filters">
        {["open", "actioned", "dismissed"].map((s) => (
          <button key={s} className={status === s ? "chip on" : "chip"} aria-pressed={status === s} onClick={() => setStatus(s)}>{s[0].toUpperCase() + s.slice(1)}</button>
        ))}
        <span className="grow" />
        {select("type", "Kind", [["", "Every kind"], ...Object.entries(TYPE_LABEL).map(([k, l]) => [k, { Story: "Stories", Series: "Series" }[l] || `${l}s`])])}
        {select("reason", "Reason", [["", "Every reason"], ...Object.entries(REASON_LABEL)])}
        {select("sort", "Order", [["", "Newest first"], ["most", "Most reported first"], ["oldest", "Longest waiting first"]])}
      </div>
      {!list && <div className="report-list" aria-hidden="true">{[0, 1, 2].map((i) => <div key={i} className="card skeleton report-wait" />)}</div>}
      {list?.length === 0 && <div className="card center muted">{filtered ? `No ${status} reports match.` : `No ${status} reports.`}</div>}
      <div className="report-list">
        {list?.map((r) => <Report key={`${r.id}${r.status}`} r={r} picked={picked.has(r.id)} onPick={() => picked.toggle(r.id)} onAct={(action) => (action === "decide" ? setDeciding([r]) : act([r], action))} canBan={me.role === "admin"} />)}
      </div>
      {more && <button className="btn load-more" onClick={loadMore}>Show more</button>}
      <BulkBar
        count={chosen.length}
        total={list?.length}
        what={["report", "reports"]}
        onAll={() => picked.set(list.map((r) => r.id))}
        onClear={clear}
        actions={
          status === "open"
            ? [
                { key: "dismiss", label: "Dismiss" },
                { key: "adults_only", label: "Adults only", hidden: chosen.some((r) => r.target_type !== "post") },
                { key: "remove", label: "Remove", danger: true, hidden: chosen.some((r) => r.target_type === "user") },
                { key: "decide", label: me.role === "admin" ? "Warn, suspend or ban" : "Warn or suspend", danger: true },
              ]
            : [{ key: "reopen", label: "Reopen" }]
        }
        onAct={(action, note) => (action === "decide" ? setDeciding(chosen) : act(chosen, action, note))}
      />
      {deciding && (
        <Decide
          who={peopleIn(deciding)}
          takesDown={contentIn(deciding)}
          reason={deciding[0].reason}
          canBan={me.role === "admin"}
          onClose={() => setDeciding(null)}
          onDecide={async ({ action, note, ...more }) => {
            await act(deciding, action, note, more);
            setDeciding(null);
          }}
        />
      )}
    </>
  );
}

/** "@ana", or "3 people". */
function peopleIn(rows) {
  const names = [...new Set(rows.map((r) => r.target_owner).filter(Boolean))];
  return names.length === 1 ? `@${names[0]}` : `${names.length} people`;
}

/** What goes when their owners are warned, suspended or banned. */
function contentIn(rows) {
  const things = rows.filter((r) => r.target_type !== "user" && r.target_state === "live");
  if (!things.length) return "";
  return things.length === 1 ? `the ${TYPE_LABEL[things[0].target_type].toLowerCase()}` : `${things.length} things they posted`;
}

function Report({ r, picked, onPick, onAct, canBan }) {
  const [busy, setBusy] = useState(false);
  const act = async (action) => {
    setBusy(true);
    await onAct(action);
    setBusy(false);
  };
  const link = targetLink(r);
  const reasons = new Map();
  for (const x of r.reports) reasons.set(x.reason, (reasons.get(x.reason) || 0) + 1);
  const account = r.target_type === "user";
  return (
    <article className={picked ? "card report picked" : "card report"} aria-label={`${TYPE_LABEL[r.target_type]} by ${r.target_owner || "a deleted account"}`}>
      <input type="checkbox" className="report-pick" aria-label="Select this report" checked={picked} onChange={onPick} />
      {r.preview_url && !account && !(r.files?.length > 1) && r.files?.[0]?.type !== "video" && <img src={r.preview_url} alt="" className="report-img" />}
      <div className="grow stack-tight">
        <div className="row gap wrap report-head">
          {[...reasons].map(([k, n]) => <span key={k} className={k === "minor_safety" ? "pill bad" : "pill"}>{REASON_LABEL[k] || k}{n > 1 && ` × ${n}`}</span>)}
          {r.open_on_target > 1 && <span className="pill warn">{r.open_on_target} people</span>}
          {STATE_LABEL[r.target_state] && <span className="pill">{STATE_LABEL[r.target_state]}</span>}
          {AUDIENCE_LABEL[r.audience] && <span className="pill">{AUDIENCE_LABEL[r.audience]}</span>}
          {!r.target_state && <span className="pill">Deleted</span>}
          <span className="grow" />
          <span className="muted tiny" title={new Date(r.created_at).toLocaleString(locale)}>{r.open_on_target > 1 ? "last reported" : "reported"} {timeAgo(r.created_at)} ago</span>
        </div>
        <Owner r={r} canBan={canBan} />
        {r.context && <Before list={r.context} />}
        <Words r={r} />
        <Files list={r.files} />
        {r.earlier.map((w) => <div key={w} className="small"><b>Before it was changed:</b><div className="report-preview" tabIndex={0}>{w}</div></div>)}
        <Reasons list={r.reports} total={r.open_on_target} />
        {r.status !== "open" && (
          <div className="muted small">
            {r.status === "dismissed" ? "Dismissed" : "Acted on"} by @{r.resolved_by || "deleted"} {timeAgo(r.resolved_at)} ago{r.note && ` · ${r.note}`}
          </div>
        )}
        <div className="row gap wrap report-actions">
          {link && <Link className="btn small" to={link[0]} target="_blank">{link[1]}</Link>}
          {r.status === "open" ? (
            <>
              <button className="btn small" disabled={busy} onClick={() => act("dismiss")}>Dismiss</button>
              {r.target_type === "post" && r.target_state === "live" && r.audience !== "adults_only" && <button className="btn small" title="Hide it from people under 18 and visitors" disabled={busy} onClick={() => act("adults_only")}>Adults only</button>}
              {!account && <button className="btn small danger-solid" disabled={busy} onClick={() => act("remove")}>Remove</button>}
              {r.owner?.role === "user" && r.owner.status !== "banned" && <button className="btn small danger-solid" disabled={busy} onClick={() => act("decide")}>{canBan ? "Warn, suspend or ban" : "Warn or suspend"}</button>}
            </>
          ) : (
            <>
              <button className="btn small" disabled={busy} onClick={() => act("reopen")}>Reopen</button>
              {r.can_undo && <button className="btn small" title="Put it back as it was, and reopen this" disabled={busy} onClick={() => act("undo")}>Undo</button>}
            </>
          )}
        </div>
      </div>
    </article>
  );
}

/** Whose it is, and what a moderator should know about them. */
function Owner({ r, canBan }) {
  const o = r.owner;
  if (!o) return <div className="muted small">{TYPE_LABEL[r.target_type]} by a deleted account</div>;
  const days = (Date.now() - new Date(o.created_at)) / 86_400_000;
  return (
    <div className="row gap wrap small report-owner">
      <Avatar user={{ username: r.target_owner, avatar_url: o.avatar_url }} size={24} />
      <span>{TYPE_LABEL[r.target_type]} by <Link to={canBan ? `/admin?tab=users&user=${encodeURIComponent(r.target_owner)}` : `/${r.target_owner}`}>@{r.target_owner}</Link>{r.target_at && r.target_type !== "user" && <span className="muted"> · {timeAgo(r.target_at)} ago</span>}</span>
      {o.role !== "user" && <span className="pill">{o.role}</span>}
      {o.status === "banned" && r.target_type !== "user" && <span className="pill bad">Banned</span>}
      {o.suspended_until && <span className="pill bad">Suspended until {day(o.suspended_until)}</span>}
      {days < 7 && <span className="pill warn">New account</span>}
      {o.actioned > 0 && <span className="pill warn">Acted on {o.actioned} {o.actioned === 1 ? "time" : "times"} before</span>}
      {o.warned > 0 && <span className="pill warn">Warned or suspended {o.warned} {o.warned === 1 ? "time" : "times"}</span>}
    </div>
  );
}

const PROOF = {
  verified: ["ok", "check", "Verified", "This is exactly what was sent. The server checked it against the encrypted message."],
  unproven: ["warn", "alert", "Not proven", "The reporter's app couldn't prove this, so it could have been changed. Weigh it with the account's other activity."],
  mismatch: ["bad", "alert", "Doesn't match", "What the reporter sent doesn't open this message. Don't rely on it."],
};

/** The words, photo, video or sound that was reported. */
function Words({ r }) {
  const e = r.evidence;
  if (!r.proof) return r.preview ? <div className="report-preview" tabIndex={0}>{r.preview}</div> : null;
  const [cls, icon, label, why] = PROOF[r.proof];
  // As the parts of the chat that open encrypted files expect a message.
  const file = r.proof === "verified" && e?.media && { attachment_url: r.evidence_file?.url, media: e.media, kind: e.kind };
  const picture = ["gif", "sticker"].includes(e?.kind) && safeUrl(e.kind, e.gif);
  return (
    <div className={`report-evidence ${cls}`}>
      <div className="small report-proof"><span className={`pill ${cls}`}><Icon name={icon} size={13} /> {label}</span> <span className="muted">{why}</span></div>
      {e?.body && <div className="report-preview" tabIndex={0}>{e.body}</div>}
      {picture && <img src={picture} alt={e.kind === "gif" ? "The GIF" : "The sticker"} className="report-sticker" loading="lazy" />}
      {e?.kind === "post" && e.post && <a className="small" href={`/p/${e.post}`} target="_blank" rel="noreferrer">Open the shared post</a>}
      {file && (!file.attachment_url ? <div className="muted small">The file was deleted 30 days after this was settled.</div> : file.kind === "image" ? <SealedPhoto m={file} /> : file.kind === "video" ? <SealedVideo m={file} /> : <SealedVoice m={file} />)}
      {r.evidence_url && !file && <a className="small" href={r.evidence_url} target="_blank" rel="noreferrer">Open the {{ image: "photo", video: "video", audio: "voice message" }[r.evidence_type]} the reporter uploaded</a>}
    </div>
  );
}

/**
 * The photos, videos and sounds that were reported. A single photo is only shown small, next to the
 * words, so it's here to open whole.
 */
export function Files({ list }) {
  if (!list?.length) return null;
  const one = list.length === 1;
  return (
    <div className="row gap wrap report-files">
      {list.map((f, i) => {
        const name = one ? "the photo" : `photo ${i + 1} of ${list.length}`;
        if (f.type === "video") return <video key={f.url} src={f.url} poster={f.thumb_url || undefined} controls preload="none" playsInline aria-label={one ? "The video" : `Video ${i + 1} of ${list.length}`} />;
        if (f.type === "audio") return <audio key={f.url} src={f.url} controls preload="none" aria-label="The voice message" />;
        return (
          <a key={f.url} className="small" href={f.url} target="_blank" rel="noreferrer" aria-label={`Open ${name}`}>
            {one ? "Open the photo" : <img src={f.thumb_url || f.url} alt="" className="report-img" loading="lazy" />}
          </a>
        );
      })}
    </div>
  );
}

/** What was said just before a reported message, if the reporter included it. */
function Before({ list }) {
  return (
    <details className="report-before small">
      <summary>{list.length === 1 ? "The message" : `The ${list.length} messages`} before it</summary>
      <ul className="plain-list">
        {list.map((m, i) => (
          <li key={i}><b>@{m.from}</b> <span className="muted tiny">{new Date(m.at).toLocaleString(locale)}</span><br />{m.body || <i className="muted">{m.kind}</i>}</li>
        ))}
      </ul>
    </details>
  );
}

/** Who reported it, with what they wrote. */
function Reasons({ list, total }) {
  const [all, setAll] = useState(false);
  const wrote = list.filter((x) => x.details);
  const shown = all ? list : (wrote.length ? wrote : list).slice(0, 2);
  return (
    <ul className="plain-list small report-reasons">
      {shown.map((x, i) => (
        <li key={i}>
          <span className="muted">@{x.reporter || "deleted"}{all && `, ${REASON_LABEL[x.reason] || x.reason}, ${timeAgo(x.created_at)} ago`}</span>{x.details && <>: “{x.details}”</>}
        </li>
      ))}
      {(list.length > shown.length || all) && list.length > 1 && (
        <li><button type="button" className="btn link small" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show less" : `Show all ${list.length}`}</button>{all && total > list.length && <span className="muted"> The newest {list.length} of {total}.</span>}</li>
      )}
    </ul>
  );
}
