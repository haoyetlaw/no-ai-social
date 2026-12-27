import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useDebounced } from "../lib/hooks";
import { live } from "../lib/live";
import { timeAgo } from "../lib/format";
import { checkFile, uploadMedia } from "../lib/upload";
import Icon from "../components/Icon";
import HelpText from "../components/HelpText";
import { toast } from "../components/PostCard";

export const CATEGORIES = [
  ["login", "Signing in", "key"],
  ["account", "My account", "tag"],
  ["bug", "Something's broken", "alert"],
  ["safety", "Safety or harassment", "shield"],
  ["content", "A post or comment", "image"],
  ["appeal", "Appeal a decision", "hammer"],
  ["feedback", "Idea or feedback", "sparkles"],
  ["other", "Something else", "help"],
];
export const CATEGORY_LABEL = Object.fromEntries(CATEGORIES.map(([k, l]) => [k, l]));

export const STATUS = {
  open: ["Waiting on support", "warn"],
  pending: ["Waiting on you", "ok"],
  resolved: ["Solved", ""],
  closed: ["Closed", ""],
};

export function StatusPill({ status, staff }) {
  const [label, tone] = STATUS[status] || [status, ""];
  // The team reads "open" as theirs to answer, and "pending" as waiting on the person.
  const text = staff ? { open: "Open", pending: "Waiting on them", resolved: "Solved", closed: "Closed" }[status] : label;
  return <span className={`pill ${tone} status-${status}`}>{text}</span>;
}

/** The person's tickets. */
export function SupportList() {
  const [items, setItems] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => api("/support/tickets").then((r) => setItems(r.items)).catch((e) => setError(e.message)), []);
  useEffect(() => {
    load();
    return live.on((ev) => ev.type === "support" && load());
  }, [load]);
  return (
    <div className="page narrow support-page">
      <div className="row help-head">
        <h1 className="large-title grow">Your tickets</h1>
        <Link className="btn primary small" to="/support/new"><Icon name="plus" size={16} /> New ticket</Link>
      </div>
      <p className="muted small">Conversations with the Human team. <Link to="/help">Browse Help</Link> for quick answers.</p>
      {error && <p role="alert" className="error">{error}</p>}
      {items === null && !error && (
        <div className="ticket-list" aria-hidden>
          {Array.from({ length: 3 }, (_, i) => <div key={i} className="ticket-row"><span className="skeleton sk-line" /><span className="skeleton sk-line" style={{ maxWidth: "80%", height: 10 }} /></div>)}
        </div>
      )}
      {items?.length === 0 && (
        <div className="empty">
          <div className="empty-icon"><Icon name="support" size={40} stroke={1.4} /></div>
          <p className="strong">No tickets yet</p>
          <p>If something isn't working or you need a hand, write to us and a person will reply.</p>
          <Link className="btn primary small" to="/support/new">Contact support</Link>
        </div>
      )}
      <div className="ticket-list">
        {items?.map((t) => (
          <Link key={t.id} to={`/support/${t.id}`} className={t.status === "pending" ? "ticket-row plain needs-you" : "ticket-row plain"}>
            <div className="row gap">
              <b className="grow ellipsis">{t.subject}</b>
              <StatusPill status={t.status} />
            </div>
            <div className="muted small ellipsis">
              {t.last_from_staff ? "Support: " : "You: "}
              {t.preview}
            </div>
            <div className="muted tiny">#{t.number} · {CATEGORY_LABEL[t.category]} · updated {timeAgo(t.updated_at)} ago</div>
          </Link>
        ))}
      </div>
    </div>
  );
}

/** Help articles that might answer the question before anyone has to wait. */
function Suggestions({ text }) {
  const q = useDebounced(text.trim(), 400);
  const [hits, setHits] = useState([]);
  useEffect(() => {
    if (q.length < 4) {
      setHits([]);
      return;
    }
    const ctl = new AbortController();
    api(`/help/search?q=${encodeURIComponent(q)}`, { signal: ctl.signal }).then((r) => setHits(r.items.slice(0, 3))).catch(() => {});
    return () => ctl.abort();
  }, [q]);
  if (!hits.length) return null;
  return (
    <div className="ticket-suggest" role="note">
      <b className="small">These might answer it right away</b>
      {hits.map((h) => (
        <Link key={h.slug} to={`/help/${h.slug}`} target="_blank" className="small">
          <Icon name="book" size={14} /> {h.title}
        </Link>
      ))}
    </div>
  );
}

/** One screenshot, uploaded as soon as it's picked. */
function useAttachment() {
  const [file, setFile] = useState(null);
  const [media, setMedia] = useState(null);
  const [progress, setProgress] = useState(0);
  const pick = async (f) => {
    if (!f) return;
    const problem = await checkFile(f, { kinds: ["image"] });
    if (problem) return toast(problem);
    setFile(URL.createObjectURL(f));
    setMedia(null);
    setProgress(0);
    try {
      setMedia(await uploadMedia(f, setProgress));
    } catch (e) {
      toast(e.message);
      setFile(null);
    }
  };
  const clear = () => {
    setFile(null);
    setMedia(null);
  };
  return { file, media, progress, pick, clear, busy: !!file && !media };
}

function AttachButton({ a }) {
  const input = useRef(null);
  return (
    <>
      <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { a.pick(e.target.files[0]); e.target.value = ""; }} />
      {a.file ? (
        <span className="ticket-attach">
          <img src={a.file} alt="Attached screenshot" />
          {a.busy && <span className="tiny muted">{Math.round(a.progress * 100)}%</span>}
          <button type="button" className="icon-btn plain" aria-label="Remove screenshot" onClick={a.clear}><Icon name="close" size={16} /></button>
        </span>
      ) : (
        <button type="button" className="btn small" onClick={() => input.current.click()}><Icon name="clip" size={16} /> Add a screenshot</button>
      )}
    </>
  );
}

/** Write to the team. Signed-out people leave an email address for the reply. */
export function NewTicket() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const nav = useNavigate();
  const initialCat = CATEGORY_LABEL[params.get("category")] ? params.get("category") : user ? "" : "login";
  const [category, setCategory] = useState(initialCat);
  const [subject, setSubject] = useState(params.get("subject") || "");
  const [body, setBody] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(null);
  const a = useAttachment();

  const submit = async (e) => {
    e.preventDefault();
    if (!category) return setError("Pick what it's about");
    setBusy(true);
    setError("");
    try {
      if (user) {
        const r = await api("/support/tickets", {
          method: "POST",
          body: { category, subject, body, media_id: a.media?.id || null, context: `${navigator.userAgent.slice(0, 200)}` },
        });
        nav(`/support/${r.id}`, { replace: true });
      } else {
        setSent(await api("/support/guest", { method: "POST", body: { category, subject, body, email, name } }));
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    return (
      <div className="page narrow support-page">
        <div className="empty">
          <div className="empty-icon"><Icon name="mail" size={40} stroke={1.4} /></div>
          <p className="strong">We got it. Your ticket is #{sent.number}</p>
          <p>We sent a private link to {email}. Use it to read our reply and add details. Check your spam folder if it doesn't arrive.</p>
          {sent.dev_link && <p className="small">Test mode: <a href={sent.dev_link}>open the ticket</a></p>}
          <Link className="btn small" to="/help">Back to Help</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page narrow support-page">
      <nav className="help-crumbs small" aria-label="Breadcrumb">
        <Link to="/help">Help</Link>
        {user && <><span aria-hidden>/</span><Link to="/support">Your tickets</Link></>}
      </nav>
      <h1 className="large-title">Contact support</h1>
      <p className="muted">A person on the team reads every message, usually within a day.</p>
      <form className="ticket-form" onSubmit={submit}>
        <fieldset>
          <legend className="strong">What's it about?</legend>
          <div className="ticket-cats">
            {CATEGORIES.map(([k, label, icon]) => (
              <label key={k} className={category === k ? "ticket-cat on" : "ticket-cat"}>
                <input type="radio" name="category" value={k} checked={category === k} onChange={() => setCategory(k)} />
                <Icon name={icon} size={18} />
                <span>{label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        {category === "safety" && (
          <p className="ticket-note small" role="note">
            <Icon name="alert" size={16} /> If someone is in immediate danger, contact your local emergency services first.
          </p>
        )}
        {!user && (
          <div className="row gap wrap">
            <label className="field grow">
              <span>Your email</span>
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="The address we should reply to" autoComplete="email" />
            </label>
            <label className="field grow">
              <span>Your name or username <span className="muted">(optional)</span></span>
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoComplete="name" />
            </label>
          </div>
        )}
        <label className="field">
          <span>Subject</span>
          <input required minLength={3} maxLength={120} value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="For example: I can't upload a video" />
        </label>
        <Suggestions text={subject} />
        <label className="field">
          <span>Tell us what happened</span>
          <textarea required rows={6} maxLength={5000} value={body} onChange={(e) => setBody(e.target.value)} placeholder="What did you try, what did you expect, and what happened instead?" />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="row gap wrap">
          {user && <AttachButton a={a} />}
          <span className="grow" />
          <button className="btn primary" disabled={busy || a.busy}>{busy ? "Sending…" : "Send to support"}</button>
        </div>
      </form>
    </div>
  );
}

/** The conversation, oldest first. */
export function Thread({ messages, staffView }) {
  return (
    <ol className="ticket-thread">
      {messages.map((m) => (
        <li key={m.id} className={`ticket-msg ${m.from_staff ? "from-staff" : "from-person"}${m.internal ? " internal" : ""}`}>
          <div className="ticket-msg-head small">
            <b>
              {m.internal ? <><Icon name="note" size={14} /> Internal note</> : m.from_staff ? <><Icon name="support" size={14} /> Human support</> : staffView ? "Them" : "You"}
            </b>
            {staffView && m.author && <span className="muted">@{m.author}</span>}
            <span className="muted">{timeAgo(m.created_at)} ago</span>
          </div>
          <HelpText text={m.body} className="ticket-body" heading="h3" />
          {m.media_url && (
            <a href={m.media_url} target="_blank" rel="noreferrer" className="ticket-shot">
              <img src={m.media_url} alt="Attached screenshot" width={m.media_width || undefined} height={m.media_height || undefined} loading="lazy" />
            </a>
          )}
        </li>
      ))}
    </ol>
  );
}

function TicketView({ data, base, guestKey, reload }) {
  const { ticket: t, messages } = data;
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const a = useAttachment();
  const q = guestKey ? `?key=${encodeURIComponent(guestKey)}` : "";
  const send = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api(`${base}/messages${q}`, { method: "POST", body: { body, media_id: a.media?.id || null } });
      setBody("");
      a.clear();
      reload();
    } catch (err) {
      toast(err.message);
    } finally {
      setBusy(false);
    }
  };
  const solved = async () => {
    await api(`${base}/resolve`, { method: "POST" }).catch((e) => toast(e.message));
    reload();
  };
  const rate = async (helpful) => {
    await api(`${base}/feedback`, { method: "POST", body: { helpful } }).catch((e) => toast(e.message));
    reload();
  };
  return (
    <>
      <header className="ticket-head">
        <div className="row gap wrap">
          <StatusPill status={t.status} />
          <span className="muted small">#{t.number} · {CATEGORY_LABEL[t.category]} · opened {timeAgo(t.created_at)} ago</span>
        </div>
        <h1 className="large-title">{t.subject}</h1>
      </header>
      {t.status === "pending" && <p className="ticket-note small" role="status"><Icon name="info" size={16} /> The team replied and is waiting for your answer.</p>}
      <Thread messages={messages} />
      {t.status === "closed" ? (
        <div className="ticket-closed muted small">
          This ticket is closed. {guestKey ? <Link to="/support/new">Open a new one</Link> : <Link to={`/support/new?subject=${encodeURIComponent(`Follow-up to #${t.number}`)}`}>Open a new one</Link>} if you need more help.
        </div>
      ) : (
        <>
          {t.status === "resolved" && !guestKey && (
            <div className="ticket-rate" role="group" aria-label="Did this solve it?">
              {t.helpful === null ? (
                <>
                  <span>Did this solve it?</span>
                  <button className="btn small" onClick={() => rate(true)}><Icon name="thumbUp" size={16} /> Yes</button>
                  <button className="btn small" onClick={() => rate(false)}><Icon name="thumbDown" size={16} /> No</button>
                </>
              ) : (
                <span className="muted small">{t.helpful ? "Glad it's sorted. Reply below if anything else comes up." : "Sorry about that. Reply below and tell us what's still wrong."}</span>
              )}
            </div>
          )}
          <form className="ticket-reply" onSubmit={send}>
            <label className="sr-only" htmlFor="ticket-reply">Your reply</label>
            <textarea id="ticket-reply" rows={3} maxLength={5000} required value={body} onChange={(e) => setBody(e.target.value)} placeholder={t.status === "resolved" ? "Reply to reopen this ticket" : "Add a reply"} />
            <div className="row gap wrap">
              {!guestKey && <AttachButton a={a} />}
              <span className="grow" />
              {!guestKey && (t.status === "open" || t.status === "pending") && (
                <button type="button" className="btn small" onClick={solved}><Icon name="check" size={16} /> It's solved</button>
              )}
              <button className="btn primary small" disabled={busy || a.busy || !body.trim()}>{busy ? "Sending…" : "Send"}</button>
            </div>
          </form>
        </>
      )}
    </>
  );
}

/** One of the person's tickets. */
export function TicketPage() {
  const { id } = useParams();
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => api(`/support/tickets/${id}`).then(setData).catch((e) => setError(e.message)), [id]);
  useEffect(() => {
    load();
    return live.on((ev) => ev.type === "support" && ev.ticket === id && load());
  }, [id, load]);
  return (
    <div className="page narrow support-page">
      <nav className="help-crumbs small" aria-label="Breadcrumb">
        <Link to="/help">Help</Link><span aria-hidden>/</span><Link to="/support">Your tickets</Link>
      </nav>
      {error && <p role="alert" className="error">{error}</p>}
      {!data && !error && <TicketSkeleton />}
      {data && <TicketView data={data} base={`/support/tickets/${id}`} reload={load} />}
    </div>
  );
}

/** A guest's ticket, opened from the private link in their email. */
export function GuestTicketPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const key = params.get("key") || "";
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(
    () => api(`/support/guest/${id}?key=${encodeURIComponent(key)}`).then(setData).catch((e) => setError(e.message)),
    [id, key]
  );
  useEffect(() => {
    load();
  }, [load]);
  return (
    <div className="page narrow support-page">
      <nav className="help-crumbs small" aria-label="Breadcrumb"><Link to="/help">Help</Link></nav>
      {error && (
        <div className="empty">
          <p className="strong">{error}</p>
          <Link className="btn small" to="/support/new">Contact support</Link>
        </div>
      )}
      {!data && !error && <TicketSkeleton />}
      {data && <TicketView data={data} base={`/support/guest/${id}`} guestKey={key} reload={load} />}
    </div>
  );
}

function TicketSkeleton() {
  return (
    <div aria-hidden>
      <span className="skeleton sk-line" style={{ display: "block", height: 28, maxWidth: "60%", margin: "12px 0 20px" }} />
      {Array.from({ length: 3 }, (_, i) => <div key={i} className="skeleton" style={{ height: 90, borderRadius: 14, marginBottom: 12 }} />)}
    </div>
  );
}
