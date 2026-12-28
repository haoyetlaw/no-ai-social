import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { refuseGenerated } from "../lib/aiLabel";
import { barValue, checkFile, describe, editVideo, kindOf, retryable, setCover, upload, videoDuration } from "../lib/upload";
import { announce } from "../lib/a11y";
import { KEEP } from "../lib/pieces";
import { keepUnfinished } from "../lib/unfinished";
import { useAuth } from "../lib/auth";
import { useDebounced } from "../lib/hooks";
import { forgetLists } from "../lib/cache";
import { useDialog } from "../lib/layers";
import { duration, whenText } from "../lib/format";
import Avatar from "./Avatar";
import Camera from "./Camera";
import Icon from "./Icon";
import { ask } from "./Dialogs";
import { toast } from "./PostCard";
import { CooldownPicker, CreditsEditor } from "./Credits";
import { AdultsOnlySwitch } from "./Safety";
import { trimSubtitles } from "../lib/subtitles";
import { SubtitleEditor, SubtitlesRows } from "./Subtitles";
import { AltEditor, PollEditor, pollReady, QuoteEmbed, TypingMeter, useWritingLog } from "./HumanSignals";
import PhotoEditor from "./PhotoEditor";
import { toIso, WhenPicker } from "./Schedule";
import { SeriesPicker } from "./Series";
import { BLANK, exportPhoto, isBlank, loadImage } from "../lib/photoEdit";
import { textLayer, written } from "../lib/photoText";
import { PAPERS, paperFile } from "../lib/storyCard";
import { tr } from "../lib/tr";
import CloseFriends from "./CloseFriends";
import VideoEditor, { reshapes } from "./VideoEditor";

const MAX_STEPS = 8;
const MAX_WORDS = 2200;

const MODES = [
  { key: "photo", label: tr("Post"), icon: "image", hint: tr("Photos and short clips, up to 10") },
  { key: "video", label: tr("Video"), icon: "play", hint: tr("Long-form, up to 1 hour") },
  { key: "reel", label: tr("Short"), icon: "reels", hint: tr("Vertical video, up to 3 minutes") },
  { key: "text", label: tr("Words"), icon: "pen", hint: tr("Just what you have to say") },
  { key: "story", label: tr("Story"), icon: "plus", hint: tr("Gone after 24 hours") },
];

const SHORT_MS = 180000;
const STORY_MS = 60000;
const STORY_CAPTION = 200;

const accepts = { photo: "image/*,video/*", video: "video/*", reel: "video/*", story: "image/*,video/*" };
const maxFiles = { photo: 10, video: 1, reel: 1, story: 10 };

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
      <input aria-label={tr("Tag people")} placeholder={tr("Tag people")} value={q} onChange={(e) => setQ(e.target.value)} />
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
            <span key={t.id} className="chip on">@{t.username} <button aria-label={tr("Remove {name}", { name: t.username })} onClick={() => setTagged(tagged.filter((x) => x.id !== t.id))}>✕</button></span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Who sees a story: everyone who can see the profile, or only close friends. */
function StoryAudience({ closeOnly, setCloseOnly }) {
  const [count, setCount] = useState(null);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    api("/me/close-friends").then((r) => setCount(r.length)).catch(() => {});
  }, []);
  return (
    <fieldset className="cr-audience">
      <legend>{tr("Who can see it")}</legend>
      <label className="radio-row"><input type="radio" name="story-audience" checked={!closeOnly} onChange={() => setCloseOnly(false)} /> {tr("Everyone who can see your profile")}</label>
      <label className="radio-row"><input type="radio" name="story-audience" checked={closeOnly} onChange={() => { setCloseOnly(true); if (count === 0) setPicking(true); }} /> <span>{tr("Close friends")} {count > 0 && <span className="muted">({count})</span>}</span></label>
      {closeOnly && count === 0 && <p className="muted small">{tr("Your list is empty, so only you would see it.")}</p>}
      <button type="button" className="btn link small" onClick={() => setPicking(true)}>{tr("Edit close friends")}</button>
      {picking && <CloseFriends onClose={() => setPicking(false)} onCount={setCount} />}
    </fieldset>
  );
}

/** A collapsible section in the details panel. */
function Section({ title, hint, children, open: initial = false }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className={open ? "cr-section open" : "cr-section"}>
      <button className="cr-section-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span><b>{title}</b>{hint && <span className="muted tiny"> {hint}</span>}</span>
        <Icon name="forward" size={14} stroke={2.4} />
      </button>
      {open && <div className="cr-section-body">{children}</div>}
    </div>
  );
}

/** A video's edit without its cover's address, which only works in the page that made it. */
const plainEdit = (ed) => ed && { ...ed, cover: ed.cover?.blob ? { ...ed.cover, url: undefined } : ed.cover };
const usableEdit = (ed) => ed && { ...ed, cover: ed.cover?.blob ? { ...ed.cover, url: URL.createObjectURL(ed.cover.blob) } : ed.cover };

/** iPhones show a video that isn't playing as black until it has been moved. */
const showFirst = (e) => e.currentTarget.paused && (e.currentTarget.currentTime = 0.01);

/** Nothing to drag from or paste with on a phone. */
const TOUCH = window.matchMedia("(pointer: coarse)").matches;

/**
 * Create: Instagram-style for photos and shorts, YouTube-style for long videos,
 * and a Threads/X-style composer for words.
 *
 * unfinished: a post from an earlier visit to carry on with (see lib/unfinished.js).
 */
const capital = (text) => text[0].toUpperCase() + text.slice(1);

export default function CreatePost({ onClose, initialType = "photo", prompt = null, quote = null, shared = null, unfinished = null }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [type, setType] = useState(initialType);
  const [files, setFiles] = useState([]); // {key, name, preview, file, u (upload state), media, error, isVideo, live}
  const [active, setActive] = useState(0);
  const [caption, setCaption] = useState((unfinished?.caption || shared?.text || "").slice(0, MAX_WORDS));
  const [title, setTitle] = useState(unfinished?.title || "");
  const [tagged, setTagged] = useState(unfinished?.tagged || []);
  const [commentsOff, setCommentsOff] = useState(!!unfinished?.commentsOff);
  const [cooldown, setCooldown] = useState(unfinished?.cooldown || 0);
  const [adults, setAdults] = useState(!!unfinished?.adults);
  const [credits, setCredits] = useState(unfinished?.credits || []);
  const [steps, setSteps] = useState([]);
  // Later than now, on this device's clock ("2027-01-05T18:00"), "" while no time is picked, or null
  // for right away. A post kept until after its time needs a new one: it must not go out at once.
  const [when, setWhen] = useState(() => (unfinished?.when && new Date(unfinished.when) > new Date() ? unfinished.when : unfinished?.when || unfinished?.later ? "" : null));
  const [series, setSeries] = useState(unfinished?.series || null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false); // to share by itself once the files are there
  const [camera, setCamera] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [poll, setPoll] = useState(unfinished?.poll || null);
  const [alt, setAlt] = useState(unfinished?.alt || []);
  const [subtitling, setSubtitling] = useState(null); // key of the video whose subtitles are open
  const [closeOnly, setCloseOnly] = useState(!!unfinished?.closeOnly); // a story for close friends
  const [card, setCard] = useState(null); // {color, file, entry}: the words story being written
  const [editing, setEditing] = useState(null); // {key, tab}: the photo or video open in an editor
  const writing = useWritingLog();
  // Words from another app count as pasted, not typed.
  const { markPaste, record } = writing;
  const start = useRef(caption);
  useEffect(() => {
    if (!start.current) return;
    markPaste();
    record(start.current);
    start.current = "";
  }, [markPaste, record]);
  const input = useRef(null);
  const stepInput = useRef(null);

  // What's being made survives the app closing. Answers and quotes don't: they belong to a moment.
  const keeper = useRef(null);
  const keeps = !prompt && !quote;
  const same = !!unfinished;
  useEffect(() => {
    if (!keeps) return;
    const k = keepUnfinished(user.id, same);
    keeper.current = k;
    return () => k.stop();
  }, [keeps, same, user.id]);
  /** Closes for good: it's posted, or not wanted. */
  const close = useCallback(() => {
    keeper.current?.drop();
    onClose();
  }, [onClose]);

  // Closing by accident (a stray click outside, or Esc) shouldn't throw away a half-made post.
  const unsaved = useRef(false);
  unsaved.current = !busy && (files.length > 0 || caption.trim() !== "" || title.trim() !== "" || steps.length > 0 || !!poll);
  const canDraft = useRef(false);
  canDraft.current = type !== "story" && !prompt;
  const asking = useRef(false);
  const requestClose = useCallback(async () => {
    if (asking.current) return;
    setWaiting(false);
    if (unsaved.current) {
      asking.current = true;
      const discard = await ask(tr("Discard this post?"), { body: canDraft.current ? tr("What you've added so far will be lost. You can save it as a draft instead.") : tr("What you've added so far will be lost."), confirm: tr("Discard"), cancel: tr("Keep editing"), danger: true });
      asking.current = false;
      if (!discard) return;
    }
    close();
  }, [close]);

  const box = useDialog(requestClose);

  // Plain files can come along to a kind that takes them: a shared photo becomes a story, a clip a
  // short. Edits and live shots can't.
  const movable = (k) =>
    k !== "text" &&
    files.length <= (maxFiles[k] || 1) &&
    files.every((f) => !f.live && !f.pedit && !f.vedit && (f.isVideo || k === "photo" || k === "story"));

  const switchMode = async (k) => {
    if (k === type) return;
    // Each kind takes different files, so some of the ones already picked can't come along.
    const keep = files.length > 0 && movable(k);
    if (files.length && !keep) {
      const what = files.length === 1 ? (files[0].isVideo ? tr("video") : tr("photo")) : tr("{n} files", { n: files.length });
      const ok = await ask(tr("Switch to {label}?", { label: MODES.find((m) => m.key === k).label }), { body: tr("The {what} you picked will be removed. Your words stay.", { what }), confirm: tr("Switch"), cancel: tr("Keep editing") });
      if (!ok) return;
    }
    files.forEach((f) => uploads.current.get(f.key)?.abort(keep ? KEEP : undefined));
    if (keep) {
      moving.current = files.map((f) => f.file);
      files.forEach((f) => f.subs && carried.current.set(f.file, f.subs));
    }
    setType(k);
    setFiles([]);
    setAlt([]);
    setActive(0);
    setError("");
  };

  const carried = useRef(new WeakMap()); // subtitles of a file that goes along to another kind

  // An entry: {key, name, file, preview, isVideo, u (upload state), origin (the upload as sent),
  // media (ready to post: the upload, or its edited version), error, live,
  // source and pedit (a photo's unedited file and its edit), vedit (a video's trim, crop and cover),
  // subs (a video's subtitles), cap (its own caption, in a story),
  // paper and words (a story that is only words: its background, and what it says)}.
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
    subs: carried.current.get(f),
    ...extra,
  });
  // Uploads in flight, so removing a file (or closing) cancels its upload.
  const uploads = useRef(new Map());
  useEffect(() => {
    const live = uploads.current;
    return () => live.forEach((c) => c.abort());
  }, []);
  // Video edits saved before their upload finished: applied as soon as it does.
  const videoEdits = useRef(new Map());
  const patcher = (setList, key) => (p) => setList((old) => old.map((x) => (x.key === key ? { ...x, ...p } : x)));
  /** Makes an uploaded video into what the editor asked for: trimmed and cropped, then its cover. */
  const finishVideo = async (setList, key, origin, ed, signal) => {
    const patch = patcher(setList, key);
    let m = origin;
    if (reshapes(ed)) {
      m = await editVideo(origin.id, { start_ms: ed.start, end_ms: ed.end ?? undefined, crop: ed.crop ?? undefined, turn: ed.turn, flip: ed.flip, mute: ed.mute, overlay: await textLayer(ed.size?.w, ed.size?.h, ed.texts) }, { signal, onUpdate: (u) => patch({ u }) });
    }
    if (ed.cover?.blob) {
      patch({ u: { phase: "cover" } });
      m = await setCover(m.id, ed.cover.blob, { label: ed.cover.label, signal });
    }
    patch({ media: m, u: null });
  };
  const track = (setList, key, work) => {
    const patch = patcher(setList, key);
    uploads.current.get(key)?.abort();
    const ctrl = new AbortController();
    uploads.current.set(key, ctrl);
    work(ctrl.signal, patch)
      .catch((err) => err.name !== "AbortError" && patch({ error: err.message, canRetry: retryable(err), u: null }))
      .finally(() => uploads.current.get(key) === ctrl && uploads.current.delete(key));
  };
  const runUpload = (setList, entry, capture) =>
    track(setList, entry.key, async (signal, patch) => {
      patch({ error: "", media: null, origin: null, u: { phase: "preparing", progress: 0 } });
      const media = await upload(entry.file, { capture, signal, source: entry.source, onUpdate: (u) => patch({ u }) });
      // Posting it would be refused, so say so now.
      refuseGenerated(media.ai_label);
      patch({ origin: media });
      const ed = videoEdits.current.get(entry.key);
      if (ed && media.media_type === "video") return finishVideo(setList, entry.key, media, ed, signal);
      patch({ media, u: null });
    });
  /** Applies (or undoes) a video's edits once its upload is there. */
  const applyVideoEdit = (entry, ed) => {
    setEditing(null);
    const blank = !reshapes(ed) && !ed.cover?.blob;
    if (blank) videoEdits.current.delete(entry.key);
    else videoEdits.current.set(entry.key, ed);
    const patch = patcher(setFiles, entry.key);
    const cut = (blank ? 0 : ed.start) - (entry.vedit?.start || 0);
    patch({ vedit: blank ? null : ed, subs: entry.subs && trimSubtitles(entry.subs, cut, blank ? undefined : (ed.end ?? ed.duration) - ed.start) });
    if (!entry.origin) return; // still uploading: it picks the edit up when it's done
    if (blank) {
      uploads.current.get(entry.key)?.abort();
      return patch({ media: entry.origin, u: null, error: "" });
    }
    track(setFiles, entry.key, (signal) => {
      patch({ media: null, error: "", u: { phase: "editing", progress: 0 } });
      return finishVideo(setFiles, entry.key, entry.origin, ed, signal);
    });
  };
  /** Photos that can be changed: not the live shots, and not one that couldn't be used. */
  const editable = (f) => !f.isVideo && !f.live && !f.paper && !(f.error && !f.origin);
  /** Gives the other photos of a carousel the shape, filter and light of this one. */
  const sameLook = (from, { aspect, filter, strength, adjust }) => {
    let turn = Promise.resolve(); // one at a time: a phone has little room for several big photos
    for (const entry of files.filter((f) => f.key !== from.key && editable(f))) {
      const was = { ...BLANK, ...entry.pedit };
      const pedit = { ...was, aspect, filter, strength, adjust, ...(aspect !== was.aspect && { pan: BLANK.pan, zoom: 1 }) };
      track(setFiles, entry.key, async (signal, patch) => {
        patch({ media: null, error: "", u: { phase: "preparing", progress: 0 } });
        const source = entry.source || entry.file;
        const url = URL.createObjectURL(source);
        const work = turn.then(async () => {
          signal.throwIfAborted();
          return isBlank(pedit) ? source : exportPhoto(await loadImage(url), pedit, { name: source.name });
        });
        turn = work.catch(() => {});
        let next = entry;
        try {
          const file = await work;
          next = { ...entry, source, file, pedit: isBlank(pedit) ? null : pedit, preview: URL.createObjectURL(file) };
        } catch (e) {
          if (signal.aborted) throw e;
          setError(tr("{name} stayed as it was. {why}", { name: entry.name, why: e.message }));
        } finally {
          URL.revokeObjectURL(url);
        }
        // Edited again or taken out meanwhile.
        signal.throwIfAborted();
        setFiles((old) => old.map((x) => (x.key === entry.key ? next : x)));
        runUpload(setFiles, next);
      });
    }
  };
  /** A photo came back from the editor: send the edited version instead. */
  const applyPhotoEdit = (entry, file, pedit, forAll) => {
    setEditing(null);
    if (forAll) sameLook(entry, pedit);
    if (file === entry.file) return;
    const next = { ...entry, source: entry.source || entry.file, file, pedit: isBlank(pedit) ? null : pedit, preview: URL.createObjectURL(file) };
    setFiles((old) => old.map((x) => (x.key === entry.key ? next : x)));
    runUpload(setFiles, next);
  };
  /** A file from the unfinished post: its upload if the server still has it, otherwise the rest of it. */
  const pickUp = (setList, entry) => {
    const { mediaId, originId } = entry;
    if (!mediaId && !originId) return runUpload(setList, entry);
    track(setList, entry.key, async (signal, patch) => {
      patch({ u: { phase: "preparing", progress: 0 } });
      const [media, origin] = await Promise.all([mediaId || originId, originId || mediaId].map((id) => api(`/media/${id}`, { signal }))).catch((e) => {
        if (e.status !== 404) throw e;
        return [];
      });
      if (media?.status !== "ready" || origin.status !== "ready") return runUpload(setList, entry);
      patch({ origin });
      const ed = videoEdits.current.get(entry.key);
      // The app closed while the edit was being applied: only that is left to do.
      if (!mediaId && ed) return finishVideo(setList, entry.key, origin, ed, signal);
      patch({ media, u: null });
    });
  };
  const startUpload = (setList, entry, capture) => {
    setList((old) => [...old, entry]);
    runUpload(setList, entry, capture);
  };
  const retry = (entry, setList = setFiles) => {
    const ed = videoEdits.current.get(entry.key);
    if (entry.origin && ed) return applyVideoEdit(entry, ed);
    runUpload(setList, entry);
  };
  const add = async (list) => {
    const room = (maxFiles[type] || 1) - files.length;
    const videoOnly = type === "video" || type === "reel";
    const picked = Array.from(list).slice(0, Math.max(room, 0));
    if (input.current) input.current.value = "";
    if (!picked.length) return setError(room <= 0 ? tr("You can add up to {maxFiles} files", { maxFiles: maxFiles[type] }) : "");
    const checks = await Promise.all(
      picked.map((f) =>
        checkFile(f, {
          kinds: videoOnly ? ["video"] : ["image", "video"],
          // A short picked too long opens the editor to trim it.
        })
      )
    );
    const chosen = picked.filter((_, i) => !checks[i]);
    setError(checks.find(Boolean) || "");
    if (!chosen.length) return;
    if (type === "video" && !title) setTitle(chosen[0].name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").slice(0, 100));
    const entries = chosen.map((f) => entryFor(f));
    entries.forEach((e) => startUpload(setFiles, e));
    if (type === "reel" && entries[0]) {
      const ms = await videoDuration(entries[0].file);
      if (ms > SHORT_MS + 999) setEditing({ key: entries[0].key, tab: "trim", why: "long" });
    }
    if (type === "story") {
      const lengths = await Promise.all(entries.map((e) => (e.isVideo ? videoDuration(e.file) : 0)));
      const long = entries.find((_, i) => lengths[i] > STORY_MS);
      if (long) setEditing({ key: long.key, tab: "trim", why: "long" });
    }
  };
  /** Opens the editor for a story that is only words: a new one, or `entry` again. */
  const openCard = async (entry) => {
    const color = entry?.paper || PAPERS[0].value;
    setCard({ color, file: await paperFile(color), entry });
  };
  const saveCard = (file, pedit) => {
    const { color, file: source, entry } = card;
    setCard(null);
    const made = { source, pedit, paper: color, words: written(pedit.texts).map((t) => t.text.trim()).join(" ") };
    if (!entry) {
      setActive(files.length);
      return startUpload(setFiles, entryFor(file, made));
    }
    const next = { ...entry, ...made, file, preview: URL.createObjectURL(file) };
    setFiles((old) => old.map((x) => (x.key === entry.key ? next : x)));
    runUpload(setFiles, next);
  };
  /** Each story has its own caption. The first one's is also the post's, so it survives changing kinds. */
  const capOf = (i) => (files[i]?.cap ?? (i === 0 ? caption : "")).slice(0, STORY_CAPTION);
  const setCap = (i, cap) => {
    if (i === 0) setCaption(cap);
    setFiles((old) => old.map((x, k) => (k === i ? { ...x, cap } : x)));
  };
  /** Puts the files in another order or leaves some out, with each story's caption staying at its own. */
  const arrange = (next) => {
    if (type !== "story") return setFiles(next);
    const caps = new Map(files.map((f, k) => [f.key, capOf(k)]));
    if (next.length) setCaption(caps.get(next[0].key));
    setFiles(next.map((f) => ({ ...f, cap: caps.get(f.key) })));
  };
  // The unfinished post's files, and from then on keeping what's here.
  const left = useRef(unfinished);
  useEffect(() => {
    const post = left.current;
    left.current = null;
    if (!post) return;
    const back = (setList, list) => {
      // A live shot can't be sent a second time, so it's only there if it had arrived.
      const entries = list.filter((f) => !f.live || f.mediaId).map(({ file, stored: _, vedit, ...f }) => ({ ...entryFor(file, f), vedit: usableEdit(vedit) }));
      setList(entries);
      for (const e of entries) {
        if (e.vedit) videoEdits.current.set(e.key, e.vedit);
        pickUpRef.current(setList, e);
      }
    };
    back(setFiles, post.files);
    back(setSteps, post.steps);
  }, []);
  const pickUpRef = useRef(pickUp);
  pickUpRef.current = pickUp;
  const listed = (f) => ({ key: f.key, name: f.name, isVideo: f.isVideo, live: f.live, note: f.note, subs: f.subs, cap: f.cap, words: f.words, mediaId: f.media?.id, originId: f.origin?.id });
  const making = { type, caption, title, tagged, credits, commentsOff, cooldown, adults, closeOnly, alt, poll, when, later: when !== null, series, files: files.map(listed), steps: steps.map(listed) };
  const mark = JSON.stringify([making, files.map((f) => [f.file.size, f.file.lastModified, f.vedit])]);
  const keepNow = useRef(null);
  keepNow.current = () => {
    const whole = (list) => list.map((f) => ({ ...listed(f), file: f.file, vedit: plainEdit(f.vedit) }));
    keeper.current?.save({ ...making, files: whole(files), steps: whole(steps) });
  };
  useEffect(() => {
    if (left.current) return;
    const t = setTimeout(() => keepNow.current(), 400);
    return () => clearTimeout(t);
  }, [mark]);
  const addRef = useRef(add);
  addRef.current = add;
  // Files from another app's share sheet.
  const fresh = useRef(shared);
  useEffect(() => {
    const s = fresh.current;
    fresh.current = null;
    if (s?.files.length) addRef.current(s.files);
  }, []);
  // Files that go with someone to another kind of post, once it has changed.
  const moving = useRef(null);
  useEffect(() => {
    const files = moving.current;
    moving.current = null;
    if (files) addRef.current(files);
  }, [type]);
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
    videoEdits.current.delete(key);
    // By file: `alt` has holes where nothing was written, and filter() would close them.
    setAlt(files.flatMap((f, k) => (f.key === key ? [] : [alt[k]])));
    arrange(files.filter((x) => x.key !== key));
    setActive(0);
  };
  const move = (i, d) => {
    const j = i + d;
    if (j < 0 || j >= files.length) return;
    const moved = (list) => {
      const copy = files.map((_, k) => list[k]);
      copy.splice(j, 0, ...copy.splice(i, 1));
      return copy;
    };
    setAlt(moved(alt));
    arrange(moved(files));
    setActive(j);
  };
  const reorder = (i, d) => {
    move(i, d);
    announce(tr("Moved to place {n} of {n2}", { n: Math.min(files.length, Math.max(1, i + d + 1)), n2: files.length }));
  };
  const dragged = useRef(null); // the thumbnail being dragged with a mouse

  const all = [...files, ...steps];
  const ready = all.every((f) => f.media) && !all.some((f) => f.error);
  const longVideo = type === "video" && files[0]?.media?.duration_ms > 180000;
  const longStory = type === "story" && files.find((f) => f.media?.duration_ms > STORY_MS);
  const complete =
    !busy &&
    !all.some((f) => f.error) &&
    (type === "story" || when !== "") &&
    credits.every((c) => c.role.trim()) &&
    (type !== "text" || pollReady(poll)) &&
    !(prompt && type === "text" && !writing.stats(caption).live) &&
    (type === "text" ? caption.trim().length > 0 && caption.length <= MAX_WORDS : files.length > 0) &&
    !(type === "video" && !title.trim()) &&
    !(type === "reel" && files[0]?.media?.duration_ms > SHORT_MS) &&
    !longStory;
  const canShare = complete && ready;

  // Share can be tapped before the files are there: then it goes out by itself.
  const saysAi = files.some((f) => f.media?.ai_label === "edited");
  const knowsAi = useRef(false); // the AI note was on the screen when they tapped Share
  const shareNow = useRef(null);
  useEffect(() => {
    if (!waiting) return;
    // Something came up that they have to see first, such as a failed upload or an AI label.
    if (!complete || (saysAi && !knowsAi.current)) return setWaiting(false);
    if (!ready) return;
    setWaiting(false);
    shareNow.current();
  }, [waiting, complete, ready, saysAi]);

  const share = async (draft = false) => {
    setBusy(true);
    setError("");
    try {
      if (type === "story") {
        await api("/stories", { method: "POST", once: true, body: {
          close_friends: closeOnly,
          // What a words story says is its description, unless there's a better one.
          items: files.map((f, k) => ({ media_id: f.media.id, caption: capOf(k), alt: (alt[k] || "").trim() || (f.words || "").slice(0, 500) })),
        } });
        close();
        toast(closeOnly ? tr("Added to your story for close friends") : tr("Added to your story"));
        navigate("/");
        window.dispatchEvent(new Event("stories-changed"));
        return;
      }
      const goesLater = when !== null && !draft;
      const kind = type === "text" ? "text" : type === "reel" ? "reel" : type === "video" ? "video" : files.length > 1 ? "carousel" : files[0].isVideo ? "reel" : "photo";
      const post = await api("/posts", {
        method: "POST",
        once: true,
        body: {
          kind,
          caption,
          title: type === "video" ? title.trim() : undefined,
          media_ids: files.map((f) => f.media.id),
          tagged: tagged.map((t) => t.username),
          comments_disabled: commentsOff,
          comment_cooldown: commentsOff ? 0 : cooldown,
          adults_only: adults,
          draft,
          publish_at: goesLater ? toIso(when) : undefined,
          series_id: type === "video" ? series?.id : undefined,
          process: steps.map((x) => ({ media_id: x.media.id, note: x.note })),
          credits: credits.map((c) => ({ username: c.user.username, role: c.role })),
          writing: type === "text" ? writing.events() || undefined : undefined,
          poll: type === "text" && poll ? { options: poll.options.map((o) => o.trim()), hours: poll.hours } : undefined,
          alt: type !== "text" ? files.map((_, k) => (alt[k] || "").trim()) : undefined,
          subtitles: files.some((f) => f.subs?.length) ? files.map((f) => f.subs || []) : undefined,
          answer_prompt: prompt ? true : undefined,
          quote_of: quote?.id,
        },
      });
      forgetLists();
      close();
      if (prompt) {
        window.dispatchEvent(new Event("prompt-changed"));
        navigate("/prompt");
      } else {
        if (goesLater) toast(tr("Scheduled for {when}", { when: whenText(post.publish_at) }));
        navigate(`/p/${post.id}`);
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  shareNow.current = share;

  const mode = MODES.find((m) => m.key === type);
  const subsEntry = subtitling && files.find((f) => f.key === subtitling);
  const editEntry = editing && files.find((f) => f.key === editing.key);

  // An edited video plays as edited once it's ready; until then, the file as picked.
  const playable = (f) => (f.isVideo && f.vedit && f.media ? f.media.url : f.preview);
  const videos = files.filter((f) => f.isVideo);

  // ---------- shared detail sections ----------
  const extras = (
    <>
      {type === "story" && files.length > 0 && (
        <>
          <StoryAudience closeOnly={closeOnly} setCloseOnly={setCloseOnly} />
          <Section title={videos.length === files.length ? tr("Describe your video") : tr("Describe your photos")} hint={alt.some((a) => a?.trim()) ? tr("added") : tr("alt text, for screen readers")}><AltEditor items={files} value={alt} onChange={setAlt} /></Section>
        </>
      )}
      {type !== "story" && (
        <>
          {type === "text" && !prompt && (
            <Section title={tr("Poll")} hint={poll ? tr("{n} choices", { n: poll.options.length }) : tr("ask everyone")} open={!!poll}><PollEditor value={poll} onChange={setPoll} /></Section>
          )}
          {type !== "text" && files.length > 0 && (
            <Section title={videos.length === files.length ? tr("Describe your video") : tr("Describe your photos")} hint={alt.some((a) => a?.trim()) ? tr("added") : tr("alt text, for screen readers")}><AltEditor items={files} value={alt} onChange={setAlt} /></Section>
          )}
          {videos.length > 0 && (
            <Section title={tr("Subtitles")} hint={videos.some((f) => f.subs?.length) ? tr("added") : tr("for people who can't hear it")}>
              <SubtitlesRows
                items={videos.map((f, i) => ({
                  key: f.key, number: i + 1, src: playable(f), count: f.subs?.length || 0,
                  // Times count from where the trimmed video starts, so it has to be there first.
                  wait: reshapes(f.vedit) && !f.media && tr("Ready once your edit is done"),
                }))}
                onOpen={(v) => setSubtitling(v.key)}
              />
            </Section>
          )}
          <Section title={tr("Tag people")} hint={tagged.length ? tr("{n} tagged", { n: tagged.length }) : ""}><TagPeople tagged={tagged} setTagged={setTagged} /></Section>
          <Section title={tr("Credits")} hint={credits.length ? tr("{n} credited", { n: credits.length }) : tr("who made it with you")}><CreditsEditor value={credits} onChange={setCredits} /></Section>
          {type !== "text" && (
            <Section title={tr("How it was made")} hint={steps.length ? tr("{n} steps", { n: steps.length }) : tr("sketches, drafts, takes")}>
              <input ref={stepInput} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => addSteps(e.target.files)} />
              <ol className="process-edit">
                {steps.map((st, i) => (
                  <li key={st.key}>
                    <span className="step-num">{i + 1}</span>
                    {st.isVideo ? <video src={st.preview} muted /> : <img src={st.preview} alt="" />}
                    <input aria-label={tr("What step {i} shows", { i: i + 1 })} placeholder={i === 0 ? tr("e.g. first pencil sketch") : tr("What changed?")} value={st.note} maxLength={120} onChange={(e) => setSteps(steps.map((x) => (x.key === st.key ? { ...x, note: e.target.value } : x)))} />
                    {st.error ? (
                      <span className="error tiny">{st.error} {st.canRetry && <button className="btn link tiny" onClick={() => retry(st, setSteps)}>{tr("Retry")}</button>}</span>
                    ) : !st.media && <span className="muted tiny">{describe(st.u) || tr("Uploading…")}</span>}
                    <button onClick={() => { cancel(st.key); setSteps(steps.filter((x) => x.key !== st.key)); }} aria-label={tr("Remove step")}>✕</button>
                  </li>
                ))}
              </ol>
              {steps.length < MAX_STEPS && <button className="btn small" onClick={() => stepInput.current.click()}>{tr("Add a step")}</button>}
            </Section>
          )}
          {type === "video" && <Section title={tr("Series")} hint={series ? series.title : tr("videos that belong together")}><SeriesPicker value={series} onChange={setSeries} /></Section>}
          {!prompt && <Section title={tr("When to post")} hint={when === null ? tr("now") : when && whenText(when)} open={when !== null}><WhenPicker value={when} onChange={setWhen} /></Section>}
          <Section title={tr("Comments")} hint={commentsOff ? tr("off") : cooldown ? tr("slow") : tr("everyone")}>
            <label className="row gap small check"><input type="checkbox" checked={commentsOff} onChange={(e) => setCommentsOff(e.target.checked)} /> {tr("Turn off comments")}</label>
            {!commentsOff && <CooldownPicker value={cooldown} onChange={setCooldown} />}
          </Section>
          {!user?.under_18 && <Section title={tr("Who it's for")} hint={adults ? tr("adults only") : tr("everyone")}><AdultsOnlySwitch checked={adults} onChange={setAdults} /></Section>}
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
      <h2>{type === "video" ? tr("Upload a video") : type === "reel" ? tr("Upload a short") : type === "story" ? tr("Add to your story") : tr("Share photos and clips")}</h2>
      <p className="muted">
        {type === "video" ? tr("Drag a video file here. Up to 1 hour and 1 GB. Your video stays private until you publish.")
          : type === "reel" ? tr("A vertical video, up to 3 minutes.")
          : type === "story" ? tr("Photos, videos up to a minute, or just words. They disappear after 24 hours.")
          : `${TOUCH ? tr("Pick one, or several to make a carousel.") : tr("Drag photos and videos here, or paste one. Two or more become a carousel.")}`}
      </p>
      <div className="row gap center">
        {!prompt && <button className="btn primary" onClick={() => input.current.click()}>{tr("Select from your device")}</button>}
        {(type === "photo" || type === "story") && (
          <button className="btn cr-live" onClick={() => setCamera(true)}><Icon name="camera" size={18} /> {tr("Shoot it live")}</button>
        )}
        {type === "story" && <button className="btn" onClick={() => openCard()}><Icon name="text" size={18} /> {tr("Write something")}</button>}
      </div>
      {error && <p className="error small cr-drop-err" role="alert">{error}</p>}
      {(type === "photo" || type === "story") && <p className="muted tiny">{prompt ? tr("Prompt answers are shot live, right now, with Human's camera.") : tr("Photos shot live here get the Shot on Human stamp.")}</p>}
    </div>
  );

  // ---------- previews ----------
  const at = Math.min(active, files.length - 1);
  const cur = files[at];
  // Progress or a failure, over the picture (or under the player for long videos, which have controls).
  const status = cur && (
    <>
      {!cur.media && !cur.error && (
        <div className="cr-progress" role="status">
          <div className={cur.u?.phase === "processing" && !cur.u.progress ? "progress waiting" : "progress"}><div style={{ width: `${Math.round(barValue(cur.u) * 100)}%` }} /></div>
          <span>{describe(cur.u) || tr("Uploading…")}</span>
          {cur.u?.detail && cur.u.phase === "uploading" && <span className="tiny cr-progress-detail">{cur.u.detail}</span>}
          {cur.u?.phase === "processing" && <span className="tiny cr-progress-detail">{tr("You can fill in the details while it converts.")}</span>}
        </div>
      )}
      {cur.error && (
        <div className="cr-progress error" role="alert">
          <span>{cur.error}</span>
          <div className="row gap center">
            {cur.canRetry && !cur.live && <button className="btn small" onClick={() => retry(cur)}>{tr("Try again")}</button>}
            {cur.canRetry || type === "photo" || files.length > 1 ? (
              <button className="btn small" onClick={() => removeFile(cur.key)}>{tr("Remove")}</button>
            ) : (
              <button className="btn small" onClick={() => { removeFile(cur.key); setTimeout(() => input.current?.click()); }}>{tr("Choose another file")}</button>
            )}
          </div>
        </div>
      )}
    </>
  );
  const aiNote = files.some((f) => f.media?.ai_label === "edited") && (
    <p className="ai-edited-note small" role="status"><Icon name="flag" size={15} /> {tr("The file says an AI tool changed part of it, so this will show as Edited with AI.")}</p>
  );
  const curSrc = cur && playable(cur);
  const openEditor = (entry, tab) => entry.paper ? openCard(entry) : setEditing({ key: entry.key, tab: tab || (entry.isVideo ? "trim" : "crop") });
  const edited = (f) => !!(f.pedit || f.vedit);
  const preview = cur && (
    <div className={`cr-preview ${type}`}>
      <div className="cr-stage">
        {cur.isVideo ? <video key={`${cur.key}-${curSrc}`} src={curSrc} preload="auto" onLoadedMetadata={showFirst} controls={type === "video"} autoPlay={type !== "video"} muted loop={type !== "video"} playsInline /> : <img src={curSrc} alt="" />}
        {cur.live && cur.media && <div className="tile-live"><Icon name="seal" size={12} /> {tr("Live")}</div>}
        {!cur.live && !(cur.error && !cur.origin) && (
          <button className={edited(cur) ? "cr-edit on" : "cr-edit"} onClick={() => openEditor(cur)} title={cur.isVideo ? tr("Trim, crop, text and cover") : tr("Crop, filters, light and text")}>
            <Icon name="adjust" size={16} /> {edited(cur) ? tr("Edited") : tr("Edit")}
          </button>
        )}
        {type !== "video" && status}
        {files.length > 1 && (
          <>
            {active > 0 && <button className="nav-arrow left" onClick={() => setActive(active - 1)} aria-label={tr("Previous")}><Icon name="back" size={16} stroke={2.4} /></button>}
            {active < files.length - 1 && <button className="nav-arrow right" onClick={() => setActive(active + 1)} aria-label={tr("Next")}><Icon name="forward" size={16} stroke={2.4} /></button>}
          </>
        )}
      </div>
      {(type === "photo" || type === "story") && (
        <div className="cr-strip">
          {files.map((f, i) => (
            <div key={f.key} className={i === active ? "cr-thumb on" : "cr-thumb"} onClick={() => setActive(i)}
              draggable={files.length > 1 && !TOUCH}
              onDragStart={(e) => { dragged.current = i; e.dataTransfer.effectAllowed = "move"; }}
              onDragEnter={() => { if (dragged.current === null || dragged.current === i) return; move(dragged.current, i - dragged.current); dragged.current = i; }}
              onDragEnd={() => (dragged.current = null)}>
              {f.isVideo ? <video src={f.preview} muted /> : <img src={f.preview} alt="" />}
              {f.error && <span className="cr-thumb-err">!</span>}
              {edited(f) && !f.error && <span className="cr-thumb-edited" title={tr("Edited")}><Icon name="adjust" size={10} stroke={2.4} /></span>}
              {!f.media && !f.error && <span className="cr-thumb-bar"><span style={{ width: `${Math.round(barValue(f.u) * 100)}%` }} /></span>}
              <div className="cr-thumb-tools">
                <button onClick={(e) => { e.stopPropagation(); reorder(i, -1); }} aria-label={tr("Move item {x} left", { x: i + 1 })}>‹</button>
                <button onClick={(e) => { e.stopPropagation(); removeFile(f.key); }} aria-label={tr("Remove item {i}", { i: i + 1 })}>✕</button>
                <button onClick={(e) => { e.stopPropagation(); reorder(i, 1); }} aria-label={tr("Move item {x} right", { x: i + 1 })}>›</button>
              </div>
            </div>
          ))}
          {files.length < maxFiles[type] && (
            <>
              {!prompt && <button className="cr-thumb add" onClick={() => input.current.click()} aria-label={tr("Add more")}>＋</button>}
              <button className="cr-thumb add live" onClick={() => setCamera(true)} aria-label={tr("Shoot it live")}><Icon name="camera" size={18} /></button>
              {type === "story" && <button className="cr-thumb add" onClick={() => openCard()} aria-label={tr("Write something")}><Icon name="text" size={18} /></button>}
            </>
          )}
        </div>
      )}
      {(type === "photo" || type === "story") && files.length > 1 && (
        <div className="cr-order">
          <button className="btn small" disabled={active === 0} onClick={() => reorder(active, -1)}><Icon name="back" size={14} stroke={2.4} /> {tr("Move left")}</button>
          <button className="btn small" onClick={() => removeFile(cur.key)}><Icon name="trash" size={14} /> {tr("Remove")}</button>
          <button className="btn small" disabled={active >= files.length - 1} onClick={() => reorder(active, 1)}>{tr("Move right")} <Icon name="forward" size={14} stroke={2.4} /></button>
        </div>
      )}
      {type === "video" && <div className="cr-status-below">{status}</div>}
      {aiNote}
      {type !== "photo" && files.length === 1 && <button className="btn link small" onClick={() => removeFile(cur.key)}>{tr("Choose a different file")}</button>}
    </div>
  );

  // The cover of a long video or short: automatic, a frame, or a picture of the person's own.
  const coverSrc = cur && (cur.vedit?.cover?.blob ? cur.vedit.cover.url : cur.media?.thumb_url || cur.origin?.thumb_url);
  const coverRow = cur?.isVideo && (type === "video" || type === "reel") && (
    <div className="cr-cover">
      <div className={type === "reel" ? "cr-cover-pic tall" : "cr-cover-pic"}>
        {coverSrc ? <img src={coverSrc} alt={tr("Cover")} /> : <Icon name="image" size={18} />}
      </div>
      <div className="grow">
        <b className="small">{tr("Cover")}</b>
        <div className="muted tiny">
          {cur.vedit?.cover?.mode === "frame" ? tr("A frame you picked") : cur.vedit?.cover?.mode === "image" ? tr("Your own picture") : coverSrc ? tr("Picked automatically") : tr("Made when the upload finishes")}
        </div>
      </div>
      <button className="btn small" onClick={() => openEditor(cur, "cover")}>{tr("Change")}</button>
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
              aria-label={prompt ? tr("Your answer") : tr("Your words")}
              placeholder={prompt ? tr("Type your answer…") : tr("What's on your mind?")}
              value={caption}
              onChange={(e) => { writing.record(e.target.value); setCaption(e.target.value); }}
              onPaste={writing.markPaste}
              onDrop={writing.markPaste}
              rows={Math.min(14, Math.max(4, caption.split("\n").length + Math.floor(caption.length / 60)))}
            />
            <div className="cr-words-tools">
              <TypingMeter stats={writing.stats(caption)} text={caption} />
              <span className="grow" />
              <svg className={left < 0 ? "char-ring over" : left < 100 ? "char-ring warn" : "char-ring"} viewBox="0 0 24 24" width="26" height="26" role="img" aria-label={tr("{left} characters left", { left })}>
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
          <h3>{tr("Details")}</h3>
          <label className="cr-field">
            <span>{tr("Title <a>(required)</a>", { a: (c) => <em>{c}</em> })}</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={100} placeholder={tr("Add a title that describes your video")} />
            <small className="muted">{title.length}/100</small>
          </label>
          <label className="cr-field">
            <span>{tr("Description")}</span>
            <textarea rows={6} value={caption} onChange={(e) => setCaption(e.target.value)} maxLength={2200} placeholder={tr("Tell viewers about your video. Use #tags.")} />
            <small className="muted">{caption.length}/2200</small>
          </label>
          {extras}
        </div>
        <div className="cr-studio-side">
          {preview}
          {coverRow}
          <div className="cr-facts">
            <div><span className="muted tiny">{tr("Filename")}</span><div className="small">{files[0].name}</div></div>
            {m && <div><span className="muted tiny">{tr("Length")}</span><div className="small">{duration(m.duration_ms)}{m.width ? ` · ${m.width}×${m.height}` : ""}</div></div>}
            {m && !longVideo && <p className="muted tiny">{tr("Under 3 minutes? You could post it as a Short instead.")}</p>}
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
            aria-label={tr("Caption")}
            rows={type === "story" ? 3 : 6}
            placeholder={type === "story" ? tr("Add a caption (optional)") : tr("Write a caption… use #tags")}
            value={type === "story" ? capOf(at) : caption}
            onChange={(e) => (type === "story" ? setCap(at, e.target.value) : setCaption(e.target.value))}
            maxLength={type === "story" ? STORY_CAPTION : 2200}
          />
          <div className="muted tiny right">{type === "story" ? capOf(at).length : caption.length}/{type === "story" ? STORY_CAPTION : 2200}</div>
          {type === "story" && files.length > 1 && <p className="muted tiny cr-each">{tr("Story {i} of {n}. Each one has its own caption.", { i: at + 1, n: files.length })}</p>}
          {longStory && (
            <p className="error small">
              {tr("Stories are up to a minute.")} <button className="btn link small" onClick={() => openEditor(longStory, "trim")}>{tr("Trim it")}</button>
            </p>
          )}
          {type === "reel" && files[0]?.media?.duration_ms > SHORT_MS && (
            <p className="error small">
              {tr("Shorts are up to 3 minutes.")} <button className="btn link small" onClick={() => openEditor(files[0], "trim")}>{tr("Trim it")}</button> {tr("or switch to Video to post this.")}
            </p>
          )}
          {coverRow}
          {extras}
        </div>
      </div>
    );
  }

  return createPortal(
    <div className="cr-backdrop" onMouseDown={requestClose}>
      <div className="creator" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={tr("Create")} onMouseDown={(e) => e.stopPropagation()}>
        <div className="cr-head">
          <button className="icon-btn" onClick={requestClose} aria-label={tr("Close")}><Icon name="close" size={20} /></button>
          <b className="cr-title">{quote ? tr("Quote") : prompt ? tr("Answer today's prompt") : type === "video" && files.length ? tr("Upload video") : capital(tr("New {label}", { label: mode.label.toLowerCase() }))}</b>
          <span className="grow" />
          {error && (type === "text" || files.length > 0) && <span role="alert" className="error small cr-err">{error}</span>}
          {type !== "story" && !prompt && when === null && (type === "text" || files.length > 0) && (
            <button className="btn" disabled={!canShare} onClick={() => share(true)}>{tr("Save draft")}</button>
          )}
          {(type === "text" || files.length > 0) && (
            <button className="btn primary" disabled={waiting || !complete} onClick={() => { knowsAi.current = saysAi; if (ready) share(); else setWaiting(true); }}>
              {busy || waiting ? tr("Sharing…") : when !== null && type !== "story" ? tr("Schedule|verb") : type === "video" ? tr("Publish") : type === "text" ? tr("Post|verb") : tr("Share")}
            </button>
          )}
        </div>
        {waiting && (
          <div className="cr-waiting" role="status">
            <span className="grow"><b>{tr("It goes out by itself when the upload is done.")}</b> {describe(all.find((f) => !f.media)?.u)}</span>
            <button className="btn small" onClick={() => setWaiting(false)}>{tr("Not yet")}</button>
          </div>
        )}
        {prompt && (
          <div className="cr-prompt"><span className="prompt-kicker"><Icon name="sun" size={14} /> {tr("Today's prompt")}</span> <b>{prompt.text}</b></div>
        )}
        <div className="cr-main" inert={waiting}>
          <nav className="cr-modes" aria-label={tr("What to create")}>
            {MODES.filter((m) => (!prompt || m.key === "photo" || m.key === "text") && (!quote || m.key === "text")).map((m) => (
              <button key={m.key} aria-pressed={m.key === type} className={m.key === type ? "cr-mode on" : "cr-mode"} onClick={() => switchMode(m.key)} title={m.hint}>
                <Icon name={m.icon} size={20} />
                <span>{m.label}</span>
              </button>
            ))}
          </nav>
          <div
            className="cr-body"
            onDragOver={(e) => type !== "text" && e.preventDefault()}
            onDrop={(e) => { if (type === "text") return; e.preventDefault(); if (!prompt && dragged.current === null) add(e.dataTransfer.files); }}
          >
            {body}
          </div>
        </div>
        <input ref={input} type="file" accept={accepts[type]} multiple={(maxFiles[type] || 1) > 1} hidden onChange={(e) => add(e.target.files)} />
        {subsEntry && (
          <SubtitleEditor
            src={playable(subsEntry)}
            fallback={subsEntry.media?.url}
            value={subsEntry.subs || []}
            onClose={() => setSubtitling(null)}
            onSave={(subs) => { patcher(setFiles, subsEntry.key)({ subs }); setSubtitling(null); }}
          />
        )}
        {editEntry && (editEntry.isVideo ? (
          <VideoEditor
            key={editEntry.key}
            src={editEntry.preview}
            fallback={editEntry.origin?.url}
            initial={editEntry.vedit}
            maxMs={type === "video" ? null : (type === "story" ? STORY_MS : SHORT_MS) - 300}
            story={type === "story"}
            startTab={editing.tab}
            onCancel={() => setEditing(null)}
            onSave={(ed) => applyVideoEdit(editEntry, ed)}
          />
        ) : (
          <PhotoEditor
            key={editEntry.key}
            file={editEntry.source || editEntry.file}
            initial={editEntry.pedit}
            others={files.filter((f) => f.key !== editEntry.key && editable(f)).length}
            onCancel={() => setEditing(null)}
            onSave={(file, pedit, forAll) => applyPhotoEdit(editEntry, file, pedit, forAll)}
          />
        ))}
      </div>
      {card && (
        <PhotoEditor
          file={card.file}
          initial={card.entry?.pedit}
          title={tr("Write a story")}
          paper={card.color}
          onPaper={(color) => paperFile(color).then((file) => setCard((c) => c && { ...c, color, file }))}
          onCancel={() => setCard(null)}
          onSave={saveCard}
        />
      )}
      {camera && <Camera onShot={shot} onClose={() => setCamera(false)} />}
    </div>,
    document.body
  );
}
