import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { barValue, checkFile, describe, kindOf, retryable, upload } from "../lib/upload";
import { useAuth } from "../lib/auth";
import { useDebounced } from "../lib/hooks";
import { duration } from "../lib/format";
import Avatar from "./Avatar";
import Camera from "./Camera";
import Icon from "./Icon";
import { ask } from "./Dialogs";
import { CooldownPicker, CreditsEditor } from "./Credits";
import { AltEditor, PollEditor, pollReady, QuoteEmbed, TypingMeter, useWritingLog } from "./HumanSignals";

const MAX_STEPS = 8;
const MAX_WORDS = 2200;

const MODES = [
  { key: "photo", label: "Post", icon: "image", hint: "Photos and short clips, up to 10" },
  { key: "video", label: "Video", icon: "play", hint: "Long-form, up to 1 hour" },
  { key: "reel", label: "Short", icon: "reels", hint: "Vertical video, up to 3 minutes" },
  { key: "text", label: "Words", icon: "comment", hint: "Just what you have to say" },
  { key: "story", label: "Story", icon: "plus", hint: "Gone after 24 hours" },
];

const accepts = { photo: "image/*,video/*", video: "video/*", reel: "video/*", story: "image/*,video/*" };
const maxFiles = { photo: 10, video: 1, reel: 1, story: 1 };

/** People to tag, picked from search. */
function TagPeople({ tagged, setTagged }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState([]);
  const term = useDebounced(q);
  useEffect(() => {
    if (!term.trim()) return setFound([]);
    let live = true;
    api(`/search/users?q=${encodeURIComponent(term)}`).then((r) => live && setFound(r)).catch(() => {});
    return () => (live = false);
  }, [term]);
  return (
    <div className="tag-people">
      <input placeholder="Tag people" value={q} onChange={(e) => setQ(e.target.value)} />
      {found.length > 0 && q && (
        <div className="suggest">
          {found.slice(0, 6).map((u) => (
            <button key={u.id} onClick={() => { if (!tagged.find((t) => t.id === u.id)) setTagged([...tagged, u]); setQ(""); setFound([]); }}>
              @{u.username} <span className="muted">{u.display_name}</span>
            </button>
          ))}
        </div>
      )}
      {tagged.length > 0 && (
        <div className="chips">
          {tagged.map((t) => (
            <span key={t.id} className="chip on">@{t.username} <button onClick={() => setTagged(tagged.filter((x) => x.id !== t.id))}>✕</button></span>
          ))}
        </div>
      )}
    </div>
  );
}

/** A collapsible section in the details panel. */
function Section({ title, hint, children, open: initial = false }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className={open ? "cr-section open" : "cr-section"}>
      <button className="cr-section-head" onClick={() => setOpen(!open)}>
        <span><b>{title}</b>{hint && <span className="muted tiny"> {hint}</span>}</span>
        <Icon name="forward" size={14} stroke={2.4} />
      </button>
      {open && <div className="cr-section-body">{children}</div>}
    </div>
  );
}

/**
 * Create: Instagram-style for photos and shorts, YouTube-style for long videos,
 * and a Threads/X-style composer for words.
 */
export default function CreatePost({ onClose, initialType = "photo", prompt = null, quote = null }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [type, setType] = useState(initialType);
  const [files, setFiles] = useState([]); // {key, name, preview, file, u (upload state), media, error, isVideo, live}
  const [active, setActive] = useState(0);
  const [caption, setCaption] = useState("");
  const [title, setTitle] = useState("");
  const [tagged, setTagged] = useState([]);
  const [commentsOff, setCommentsOff] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [credits, setCredits] = useState([]);
  const [steps, setSteps] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [camera, setCamera] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [poll, setPoll] = useState(null);
  const [alt, setAlt] = useState([]);
  const writing = useWritingLog();
  const input = useRef(null);
  const stepInput = useRef(null);

  // Closing by accident (a stray click outside, or Esc) shouldn't throw away a half-made post.
  const unsaved = useRef(false);
  unsaved.current = !busy && (files.length > 0 || caption.trim() !== "" || title.trim() !== "" || steps.length > 0 || !!poll);
  const asking = useRef(false);
  const requestClose = useCallback(async () => {
    if (asking.current) return;
    if (unsaved.current) {
      asking.current = true;
      const discard = await ask("Discard this post?", { body: "What you've added so far will be lost. You can save it as a draft instead.", confirm: "Discard", cancel: "Keep editing", danger: true });
      asking.current = false;
      if (!discard) return;
    }
    onClose();
  }, [onClose]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !camera && !asking.current && requestClose();
    window.addEventListener("keydown", onKey);
    document.body.classList.add("no-scroll");
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.classList.remove("no-scroll");
    };
  }, [requestClose, camera]);

  const switchMode = (k) => {
    if (k === type) return;
    files.forEach((f) => uploads.current.get(f.key)?.abort());
    setType(k);
    setFiles([]);
    setAlt([]);
    setActive(0);
    setError("");
  };

  const entryFor = (f, extra = {}) => ({
    key: `${f.name}-${f.size}-${Math.random()}`,
    name: f.name,
    size: f.size,
    file: f,
    preview: URL.createObjectURL(f),
    isVideo: kindOf(f) === "video",
    u: null,
    media: null,
    error: "",
    ...extra,
  });
  // Uploads in flight, so removing a file (or closing) cancels its upload.
  const uploads = useRef(new Map());
  useEffect(() => {
    const live = uploads.current;
    return () => live.forEach((c) => c.abort());
  }, []);
  const runUpload = (setList, entry, capture) => {
    const patch = (p) => setList((old) => old.map((x) => (x.key === entry.key ? { ...x, ...p } : x)));
    const ctrl = new AbortController();
    uploads.current.set(entry.key, ctrl);
    patch({ error: "", u: { phase: "preparing", progress: 0 } });
    upload(entry.file, { capture, signal: ctrl.signal, onUpdate: (u) => patch({ u }) })
      .then((media) => patch({ media, u: null }))
      .catch((err) => err.name !== "AbortError" && patch({ error: err.message, canRetry: retryable(err), u: null }))
      .finally(() => uploads.current.delete(entry.key));
  };
  const startUpload = (setList, entry, capture) => {
    setList((old) => [...old, entry]);
    runUpload(setList, entry, capture);
  };
  const retry = (entry, setList = setFiles) => runUpload(setList, entry);
  const add = async (list) => {
    const room = (maxFiles[type] || 1) - files.length;
    const videoOnly = type === "video" || type === "reel";
    const picked = Array.from(list).slice(0, Math.max(room, 0));
    if (input.current) input.current.value = "";
    if (!picked.length) return setError(room <= 0 ? `You can add up to ${maxFiles[type]} files` : "");
    const checks = await Promise.all(
      picked.map((f) =>
        checkFile(f, {
          kinds: videoOnly ? ["video"] : ["image", "video"],
          maxVideoMs: type === "reel" ? 180000 : undefined,
          tooLongHint: type === "reel" ? "Post it as a Video instead." : "",
        })
      )
    );
    const chosen = picked.filter((_, i) => !checks[i]);
    setError(checks.find(Boolean) || "");
    if (!chosen.length) return;
    if (type === "video" && !title) setTitle(chosen[0].name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").slice(0, 100));
    chosen.forEach((f) => startUpload(setFiles, entryFor(f)));
  };
  const shot = (file, ticket) => {
    setCamera(false);
    if (files.length >= (maxFiles[type] || 1)) return;
    startUpload(setFiles, entryFor(file, { live: true }), ticket);
  };
  const addSteps = async (list) => {
    const picked = Array.from(list).slice(0, MAX_STEPS - steps.length);
    stepInput.current.value = "";
    const checks = await Promise.all(picked.map((f) => checkFile(f)));
    setError(checks.find(Boolean) || "");
    picked.filter((_, i) => !checks[i]).forEach((f) => startUpload(setSteps, entryFor(f, { note: "" })));
  };
  // Paste a photo or video straight in.
  const addRef = useRef(add);
  addRef.current = add;
  useEffect(() => {
    const onPaste = (e) => {
      const pasted = [...(e.clipboardData?.files || [])];
      if (type === "text" || prompt || !pasted.length) return;
      e.preventDefault();
      addRef.current(pasted);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [type, prompt]);
  const cancel = (key) => uploads.current.get(key)?.abort();
  const removeFile = (key) => {
    cancel(key);
    setAlt(alt.filter((_, k) => files[k]?.key !== key));
    setFiles(files.filter((x) => x.key !== key));
    setActive(0);
  };
  const move = (i, d) => {
    const j = i + d;
    if (j < 0 || j >= files.length) return;
    const copy = [...files];
    [copy[i], copy[j]] = [copy[j], copy[i]];
    const a2 = [...alt];
    [a2[i], a2[j]] = [a2[j], a2[i]];
    setAlt(a2);
    setFiles(copy);
    setActive(j);
  };

  const all = [...files, ...steps];
  const ready = all.every((f) => f.media) && !all.some((f) => f.error);
  const longVideo = type === "video" && files[0]?.media?.duration_ms > 180000;
  const canShare =
    !busy &&
    ready &&
    credits.every((c) => c.role.trim()) &&
    (type !== "text" || pollReady(poll)) &&
    !(prompt && type === "text" && !writing.stats(caption).live) &&
    (type === "text" ? caption.trim().length > 0 && caption.length <= MAX_WORDS : files.length > 0) &&
    !(type === "video" && !title.trim()) &&
    !(type === "reel" && files[0]?.media?.duration_ms > 180000);

  const share = async (draft = false) => {
    setBusy(true);
    setError("");
    try {
      if (type === "story") {
        await api("/stories", { method: "POST", body: { media_id: files[0].media.id, caption } });
        onClose();
        navigate("/");
        window.dispatchEvent(new Event("stories-changed"));
        return;
      }
      const kind = type === "text" ? "text" : type === "reel" ? "reel" : type === "video" ? "video" : files.length > 1 ? "carousel" : files[0].isVideo ? "reel" : "photo";
      const post = await api("/posts", {
        method: "POST",
        body: {
          kind,
          caption,
          title: type === "video" ? title.trim() : undefined,
          media_ids: files.map((f) => f.media.id),
          tagged: tagged.map((t) => t.username),
          comments_disabled: commentsOff,
          comment_cooldown: commentsOff ? 0 : cooldown,
          draft,
          process: steps.map((x) => ({ media_id: x.media.id, note: x.note })),
          credits: credits.map((c) => ({ username: c.user.username, role: c.role })),
          writing: type === "text" ? writing.events() || undefined : undefined,
          poll: type === "text" && poll ? { options: poll.options.map((o) => o.trim()), hours: poll.hours } : undefined,
          alt: type !== "text" ? files.map((_, k) => (alt[k] || "").trim()) : undefined,
          answer_prompt: prompt ? true : undefined,
          quote_of: quote?.id,
        },
      });
      onClose();
      if (prompt) {
        window.dispatchEvent(new Event("prompt-changed"));
        navigate("/prompt");
      } else navigate(`/p/${post.id}`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  const mode = MODES.find((m) => m.key === type);

  // ---------- shared detail sections ----------
  const extras = (
    <>
      {type !== "story" && (
        <>
          {type === "text" && !prompt && (
            <Section title="Poll" hint={poll ? `${poll.options.length} choices` : "ask everyone"} open={!!poll}><PollEditor value={poll} onChange={setPoll} /></Section>
          )}
          {type !== "text" && files.length > 0 && (
            <Section title="Describe your photos" hint={alt.some((a) => a?.trim()) ? "added" : "alt text, for screen readers"}><AltEditor items={files} value={alt} onChange={setAlt} /></Section>
          )}
          <Section title="Tag people" hint={tagged.length ? `${tagged.length} tagged` : ""}><TagPeople tagged={tagged} setTagged={setTagged} /></Section>
          <Section title="Credits" hint={credits.length ? `${credits.length} credited` : "who made it with you"}><CreditsEditor value={credits} onChange={setCredits} /></Section>
          {type !== "text" && (
            <Section title="How it was made" hint={steps.length ? `${steps.length} steps` : "sketches, drafts, takes"}>
              <input ref={stepInput} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => addSteps(e.target.files)} />
              <ol className="process-edit">
                {steps.map((st, i) => (
                  <li key={st.key}>
                    <span className="step-num">{i + 1}</span>
                    {st.isVideo ? <video src={st.preview} muted /> : <img src={st.preview} alt="" />}
                    <input placeholder={i === 0 ? "e.g. first pencil sketch" : "What changed?"} value={st.note} maxLength={120} onChange={(e) => setSteps(steps.map((x) => (x.key === st.key ? { ...x, note: e.target.value } : x)))} />
                    {st.error ? (
                      <span className="error tiny">{st.error} {st.canRetry && <button className="btn link tiny" onClick={() => retry(st, setSteps)}>Retry</button>}</span>
                    ) : !st.media && <span className="muted tiny">{describe(st.u) || "Uploading…"}</span>}
                    <button onClick={() => { cancel(st.key); setSteps(steps.filter((x) => x.key !== st.key)); }} aria-label="Remove step">✕</button>
                  </li>
                ))}
              </ol>
              {steps.length < MAX_STEPS && <button className="btn small" onClick={() => stepInput.current.click()}>Add a step</button>}
            </Section>
          )}
          <Section title="Comments" hint={commentsOff ? "off" : cooldown ? "slow" : "everyone"}>
            <label className="row gap small check"><input type="checkbox" checked={commentsOff} onChange={(e) => setCommentsOff(e.target.checked)} /> Turn off comments</label>
            {!commentsOff && <CooldownPicker value={cooldown} onChange={setCooldown} />}
          </Section>
        </>
      )}
    </>
  );

  // ---------- picker (no files yet) ----------
  const picker = (
    <div
      className={dragging ? "cr-drop on" : "cr-drop"}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={() => setDragging(false)}
    >
      <div className="cr-drop-art"><Icon name={type === "video" ? "play" : type === "reel" ? "reels" : "image"} size={54} stroke={1.3} /></div>
      <h2>{type === "video" ? "Upload a video" : type === "reel" ? "Upload a short" : type === "story" ? "Add to your story" : "Share photos and clips"}</h2>
      <p className="muted">
        {type === "video" ? "Drag a video file here. Up to 1 hour and 1 GB. Your video stays private until you publish."
          : type === "reel" ? "A vertical video, up to 3 minutes."
          : type === "story" ? "A photo or video that disappears after 24 hours."
          : "Drag photos and videos here, or paste one. Two or more become a carousel."}
      </p>
      <div className="row gap center">
        {!prompt && <button className="btn primary" onClick={() => input.current.click()}>Select from your device</button>}
        {(type === "photo" || type === "story") && (
          <button className="btn cr-live" onClick={() => setCamera(true)}><Icon name="camera" size={18} /> Shoot it live</button>
        )}
      </div>
      {error && <p className="error small cr-drop-err" role="alert">{error}</p>}
      {(type === "photo" || type === "story") && <p className="muted tiny">{prompt ? "Prompt answers are shot live, right now, with Human's camera." : "Photos shot live here get the Shot on Human stamp."}</p>}
    </div>
  );

  // ---------- previews ----------
  const cur = files[Math.min(active, files.length - 1)];
  // Progress or a failure, over the picture (or under the player for long videos, which have controls).
  const status = cur && (
    <>
      {!cur.media && !cur.error && (
        <div className="cr-progress" role="status">
          <div className={cur.u?.phase === "processing" && !cur.u.progress ? "progress waiting" : "progress"}><div style={{ width: `${Math.round(barValue(cur.u) * 100)}%` }} /></div>
          <span>{describe(cur.u) || "Uploading…"}</span>
          {cur.u?.detail && cur.u.phase === "uploading" && <span className="tiny cr-progress-detail">{cur.u.detail}</span>}
          {cur.u?.phase === "processing" && <span className="tiny cr-progress-detail">You can fill in the details while it converts.</span>}
        </div>
      )}
      {cur.error && (
        <div className="cr-progress error" role="alert">
          <span>{cur.error}</span>
          <div className="row gap center">
            {cur.canRetry && !cur.live && <button className="btn small" onClick={() => retry(cur)}>Try again</button>}
            {cur.canRetry || type === "photo" ? (
              <button className="btn small" onClick={() => removeFile(cur.key)}>Remove</button>
            ) : (
              <button className="btn small" onClick={() => { removeFile(cur.key); setTimeout(() => input.current?.click()); }}>Choose another file</button>
            )}
          </div>
        </div>
      )}
    </>
  );
  const preview = cur && (
    <div className={`cr-preview ${type}`}>
      <div className="cr-stage">
        {cur.isVideo ? <video key={cur.key} src={cur.preview} controls={type === "video"} autoPlay={type !== "video"} muted loop={type !== "video"} playsInline /> : <img src={cur.preview} alt="" />}
        {cur.live && cur.media && <div className="tile-live"><Icon name="seal" size={12} /> Live</div>}
        {type !== "video" && status}
        {files.length > 1 && (
          <>
            {active > 0 && <button className="nav-arrow left" onClick={() => setActive(active - 1)} aria-label="Previous"><Icon name="back" size={16} stroke={2.4} /></button>}
            {active < files.length - 1 && <button className="nav-arrow right" onClick={() => setActive(active + 1)} aria-label="Next"><Icon name="forward" size={16} stroke={2.4} /></button>}
          </>
        )}
      </div>
      {type === "photo" && (
        <div className="cr-strip">
          {files.map((f, i) => (
            <div key={f.key} className={i === active ? "cr-thumb on" : "cr-thumb"} onClick={() => setActive(i)}>
              {f.isVideo ? <video src={f.preview} muted /> : <img src={f.preview} alt="" />}
              {f.error && <span className="cr-thumb-err">!</span>}
              {!f.media && !f.error && <span className="cr-thumb-bar"><span style={{ width: `${Math.round(barValue(f.u) * 100)}%` }} /></span>}
              <div className="cr-thumb-tools">
                <button onClick={(e) => { e.stopPropagation(); move(i, -1); }} aria-label="Move left">‹</button>
                <button onClick={(e) => { e.stopPropagation(); removeFile(f.key); }} aria-label="Remove">✕</button>
                <button onClick={(e) => { e.stopPropagation(); move(i, 1); }} aria-label="Move right">›</button>
              </div>
            </div>
          ))}
          {files.length < 10 && (
            <>
              {!prompt && <button className="cr-thumb add" onClick={() => input.current.click()} aria-label="Add more">＋</button>}
              <button className="cr-thumb add live" onClick={() => setCamera(true)} aria-label="Shoot it live"><Icon name="camera" size={18} /></button>
            </>
          )}
        </div>
      )}
      {type === "video" && <div className="cr-status-below">{status}</div>}
      {type !== "photo" && <button className="btn link small" onClick={() => removeFile(cur.key)}>Choose a different file</button>}
    </div>
  );

  // ---------- bodies per mode ----------
  let body;
  if (type === "text") {
    const left = MAX_WORDS - caption.length;
    const pct = Math.min(caption.length / MAX_WORDS, 1);
    body = (
      <div className="cr-words">
        <div className="cr-compose">
          <Avatar user={user} size={44} />
          <div className="grow">
            <div className="strong">{user.username}</div>
            <textarea
              autoFocus
              className="cr-words-input"
              placeholder={prompt ? "Type your answer…" : "What's on your mind?"}
              value={caption}
              onChange={(e) => { writing.record(e.target.value); setCaption(e.target.value); }}
              onPaste={writing.markPaste}
              onDrop={writing.markPaste}
              rows={Math.min(14, Math.max(4, caption.split("\n").length + Math.floor(caption.length / 60)))}
            />
            <div className="cr-words-tools">
              <TypingMeter stats={writing.stats(caption)} text={caption} />
              <span className="grow" />
              <svg className={left < 0 ? "ring over" : left < 100 ? "ring warn" : "ring"} viewBox="0 0 24 24" width="26" height="26" aria-label={`${left} characters left`}>
                <circle cx="12" cy="12" r="10" />
                <circle cx="12" cy="12" r="10" className="fill" style={{ strokeDasharray: `${pct * 62.8} 62.8` }} />
              </svg>
              {left < 100 && <span className={left < 0 ? "error tiny" : "muted tiny"}>{left}</span>}
            </div>
            {quote && <QuoteEmbed p={{ quoted: quote, quote_of: quote.id }} still />}
          </div>
        </div>
        <div className="cr-panel">{extras}</div>
      </div>
    );
  } else if (!files.length) {
    body = picker;
  } else if (type === "video") {
    const m = files[0]?.media;
    body = (
      <div className="cr-studio">
        <div className="cr-studio-form">
          <h3>Details</h3>
          <label className="cr-field">
            <span>Title <em>(required)</em></span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} placeholder="Add a title that describes your video" />
            <small className="muted">{title.length}/100</small>
          </label>
          <label className="cr-field">
            <span>Description</span>
            <textarea rows={6} value={caption} onChange={(e) => setCaption(e.target.value)} maxLength={2200} placeholder="Tell viewers about your video. Use #tags." />
            <small className="muted">{caption.length}/2200</small>
          </label>
          {extras}
        </div>
        <div className="cr-studio-side">
          {preview}
          <div className="cr-facts">
            <div><span className="muted tiny">Filename</span><div className="small">{files[0].name}</div></div>
            {m && <div><span className="muted tiny">Length</span><div className="small">{duration(m.duration_ms)}{m.width ? ` · ${m.width}×${m.height}` : ""}</div></div>}
            {m && !longVideo && <p className="muted tiny">Under 3 minutes? You could post it as a Short instead.</p>}
          </div>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="cr-split">
        {preview}
        <div className="cr-panel">
          <div className="row gap cr-me"><Avatar user={user} size={32} /><b>{user.username}</b></div>
          <textarea
            className="cr-caption"
            rows={type === "story" ? 3 : 6}
            placeholder={type === "story" ? "Add a caption (optional)" : "Write a caption… use #tags"}
            value={caption}
            onChange={(e) => setCaption(e.target.value)}
            maxLength={type === "story" ? 200 : 2200}
          />
          <div className="muted tiny right">{caption.length}/{type === "story" ? 200 : 2200}</div>
          {type === "reel" && files[0]?.media?.duration_ms > 180000 && <p className="error small">Shorts are up to 3 minutes. Switch to Video to post this.</p>}
          {extras}
        </div>
      </div>
    );
  }

  return createPortal(
    <div className="cr-backdrop" onMouseDown={requestClose}>
      <div className="creator" role="dialog" aria-label="Create" onMouseDown={(e) => e.stopPropagation()}>
        <header className="cr-head">
          <button className="icon-btn" onClick={requestClose} aria-label="Close"><Icon name="close" size={20} /></button>
          <b className="cr-title">{quote ? "Quote" : prompt ? "Answer today's prompt" : type === "video" && files.length ? "Upload video" : `New ${mode.label.toLowerCase()}`}</b>
          <span className="grow" />
          {error && (type === "text" || files.length > 0) && <span className="error small cr-err">{error}</span>}
          {type !== "story" && !prompt && (type === "text" || files.length > 0) && (
            <button className="btn" disabled={!canShare} onClick={() => share(true)}>Save draft</button>
          )}
          {(type === "text" || files.length > 0) && (
            <button className="btn primary" disabled={!canShare} onClick={() => share()}>
              {busy ? "Sharing…" : type === "video" ? "Publish" : type === "text" ? "Post" : "Share"}
            </button>
          )}
        </header>
        {prompt && (
          <div className="cr-prompt"><span className="prompt-kicker"><Icon name="sun" size={14} /> Today's prompt</span> <b>{prompt.text}</b></div>
        )}
        <div className="cr-main">
          <nav className="cr-modes" aria-label="What to create">
            {MODES.filter((m) => (!prompt || m.key === "photo" || m.key === "text") && (!quote || m.key === "text")).map((m) => (
              <button key={m.key} className={m.key === type ? "cr-mode on" : "cr-mode"} onClick={() => switchMode(m.key)} title={m.hint}>
                <Icon name={m.icon} size={20} />
                <span>{m.label}</span>
              </button>
            ))}
          </nav>
          <div
            className="cr-body"
            onDragOver={(e) => type !== "text" && e.preventDefault()}
            onDrop={(e) => { if (type === "text") return; e.preventDefault(); if (!prompt) add(e.dataTransfer.files); }}
          >
            {body}
          </div>
        </div>
        <input ref={input} type="file" accept={accepts[type]} multiple={(maxFiles[type] || 1) > 1} hidden onChange={(e) => add(e.target.files)} />
      </div>
      {camera && <Camera onShot={shot} onClose={() => setCamera(false)} />}
    </div>,
    document.body
  );
}
