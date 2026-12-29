import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { access, byKeyboard, glide } from "../lib/a11y";
import { api } from "../lib/api";
import { duration as fmt } from "../lib/format";
import { isApple, isHandheld, isWeb } from "../lib/device";
import { useEscape } from "../lib/layers";
import { tellPosition, useNowPlaying } from "../lib/nowPlaying";
import { fillScreen } from "../lib/phone";
import { FAST, useHoldFast } from "../lib/useHoldFast";
import { useSubtitles, useSubtitlesOn } from "../lib/subtitles";
import { usePlayed } from "../lib/views";
import { usesLess } from "../lib/data";
import { tr } from "../lib/tr";
import Icon from "./Icon";
import { SubtitlesButton, SubtitleText } from "./Subtitles";

/*
 * Human's own player for long videos.
 * Controls: play, seek bar with buffered range and a frame preview on hover, volume, time,
 * speed, quality, theater, picture-in-picture and fullscreen. Remembers where you stopped,
 * your volume and your speed. Holding it down plays it twice as fast. Keyboard shortcuts follow the usual conventions (press ? to see them).
 */

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const PREFS_KEY = "human:player";
const resumeKey = (id) => `human:resume:${id}`;
const HIDE_AFTER = 2600;

const SHORTCUTS = [
  [tr("Space or K"), tr("Play or pause")],
  ["J / L", tr("Back or forward 10 seconds")],
  ["← / →", tr("Back or forward 5 seconds")],
  ["↑ / ↓", tr("Volume up or down")],
  ["M", tr("Mute")],
  ["C", tr("Subtitles on or off, if there are any")],
  ["F", tr("Fullscreen")],
  ["T", tr("Theater mode")],
  ["I", tr("Picture in picture")],
  [tr("0 to 9"), tr("Jump to 0% to 90%")],
  [tr("Home / End"), tr("Start or end")],
  [", / .", tr("Step one frame (while paused)")],
  ["< / >", tr("Slower or faster")],
  ["?", tr("Show these shortcuts")],
];

function readPrefs() {
  const start = { volume: 1, muted: false, rate: 1, quality: "auto", next: true };
  try {
    return { ...start, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") };
  } catch {
    return start;
  }
}
function savePrefs(patch) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...patch }));
  } catch {
    /* private mode */
  }
}

/** Saved position for a video, or 0. */
export function resumeAt(id) {
  try {
    return Number(localStorage.getItem(resumeKey(id))) || 0;
  } catch {
    return 0;
  }
}

/** Every version of the video we can play, best first. */
function sourcesOf(media) {
  // Sizes are named by the short side ("720p"), whichever way the video is turned.
  const own = Math.min(media.width || 0, media.height || 0) || media.height || 0;
  const list = [{ height: own, url: media.url, source: true }];
  for (const v of media.variants || []) if (v?.url && v.height && (!own || v.height < own)) list.push({ height: v.height, url: v.url });
  return list.sort((a, b) => b.height - a.height);
}
const qualityLabel = (s) => (s.height ? `${s.height}p` : tr("Original"));

/** Before there's a player to measure, it goes by the window: a wrong first pick is fetched for nothing. */
function pickAuto(sources, el) {
  if (sources.length < 2) return sources[0];
  const need = (el?.clientHeight || Math.min(window.innerHeight, (window.innerWidth * 9) / 16)) * (window.devicePixelRatio || 1);
  const fits = [...sources].reverse().find((s) => s.height >= need * 0.9) || sources[0];
  return usesLess() ? sources[sources.length - 1] : fits;
}

// The volume slider is an input too, but nobody types in it.
const slider = (t) => t?.tagName === "INPUT" && t.type === "range";
const SLIDES = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"];
const typing = (t) => t && !slider(t) && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);

/** The same file. Its address changes now and then, because it's only good for some hours. */
const sameFile = (a, b) => a.split("?")[0] === b.split("?")[0];

/** `go`: a ref that gets a function to jump to a time, in seconds. */
export default function VideoPlayer({ media: given, postId, title, by, next, go, onTheater, theater = false, autoPlay = true }) {
  const navigate = useNavigate();
  const wrap = useRef(null);
  const video = useRef(null);
  const bar = useRef(null);
  const preview = useRef(null);
  const canvas = useRef(null);
  const hideTimer = useRef(0);
  const flashTimer = useRef(0);
  const lastSave = useRef(0);
  const clickTimer = useRef(0);
  const touch = useRef({ x: 0, y: 0 });
  const lastTap = useRef({ t: 0, side: 0, times: 0 });
  const spot = useRef(null); // { t, d }: how far this video is, once it's known
  const pendingSeek = useRef(null);
  const wanted = useRef(null); // whether it should be playing, once it has been played or paused
  const previewBusy = useRef(false);
  const previewWant = useRef(null);
  const [previews, setPreviews] = useState(false); // someone went over the bar, so its little pictures load

  // After its address ran out, there's a newer one than the page came with.
  const [renewed, setRenewed] = useState(null);
  const media = renewed?.of === given ? renewed.media : given;
  const sources = useMemo(() => sourcesOf(media), [media]);
  const [prefs] = useState(readPrefs);
  const [quality, setQuality] = useState(prefs.quality);
  const [src, setSrc] = useState(() => (quality === "auto" ? pickAuto(sources, null) : sources.find((s) => s.height === quality) || sources[0]));
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [dur, setDur] = useState((media.duration_ms || 0) / 1000);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(prefs.volume);
  const [muted, setMuted] = useState(prefs.muted);
  const [rate, setRate] = useState(prefs.rate);
  const [waiting, setWaiting] = useState(false);
  const [active, setActive] = useState(true);
  const [keyed, setKeyed] = useState(false); // the keyboard is on one of the controls, so they stay
  const [menu, setMenu] = useState(null); // null | "main" | "speed" | "quality"
  const [full, setFull] = useState(false);
  const [filled, setFilled] = useState(false); // over the whole page, where the browser has no full screen
  const [autoNext, setAutoNext] = useState(prefs.next);
  const [loop, setLoop] = useState(false);
  const [tries, setTries] = useState(0);
  const [pip, setPip] = useState(false);
  const [hover, setHover] = useState(null); // { x, t }
  const [dragging, setDragging] = useState(false);
  const [flash, setFlash] = useState(null); // { icon, text, side }
  const [resumed, setResumed] = useState(0);
  const [ended, setEnded] = useState(false);
  const [help, setHelp] = useState(false);
  const [countdown, setCountdown] = useState(null);
  const [error, setError] = useState("");

  const element = `${src.url} ${tries}`; // changes when another <video> takes over
  const line = useSubtitles(video, { postId, media, src: element });
  const { fast, hold, wasHeld } = useHoldFast(video, rate);
  const [, flipSubtitles] = useSubtitlesOn();
  const played = usePlayed(postId);

  const gear = useRef(null);
  const menuBox = useRef(null);
  const helpBox = useRef(null);

  const v = () => video.current;

  // Pick the starting quality once we know the player's size.
  const picked = useRef(false);
  useEffect(() => {
    // Saving a new title answers with new addresses for the same files. What's playing goes on.
    if (picked.current && sources.some((s) => sameFile(s.url, src.url))) return;
    picked.current = true;
    if (quality === "auto") setSrc(pickAuto(sources, wrap.current));
    else setSrc(sources.find((s) => s.height === quality) || sources[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources]);

  // ---------- visibility of the controls ----------
  const poke = useCallback(() => {
    setActive(true);
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setActive(false), HIDE_AFTER);
  }, []);
  useEffect(() => () => { clearTimeout(hideTimer.current); clearTimeout(flashTimer.current); clearTimeout(clickTimer.current); }, []);
  const showControls = !fast && (!playing || active || menu || dragging || hover || ended || help);

  const showFlash = (icon, text, side) => {
    setFlash({ icon, text, side, k: Date.now() });
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 650);
  };

  // ---------- actions ----------
  const toggle = useCallback(() => {
    const el = v();
    if (!el) return;
    if (el.paused || el.ended) {
      setEnded(false);
      setCountdown(null);
      el.play().catch(() => {});
      showFlash("play");
    } else {
      el.pause();
      showFlash("pause");
    }
  }, []);

  const seekTo = useCallback((t) => {
    const el = v();
    if (!el || !isFinite(t)) return;
    const d = el.duration || dur;
    el.currentTime = Math.max(0, Math.min(d ? d - 0.05 : t, t));
    setTime(el.currentTime);
    spot.current = { t: el.currentTime, d };
    // Another quality is still on its way: it goes on from here, not from where it was asked for.
    if (pendingSeek.current) pendingSeek.current.t = el.currentTime;
    tellPosition(el);
    if (t < d - 0.5) { setEnded(false); setCountdown(null); }
  }, [dur]);

  const skip = useCallback((s) => {
    const el = v();
    if (!el) return;
    seekTo(el.currentTime + s);
    showFlash(s > 0 ? "fwd" : "rew", tr("{s} seconds", { s: Math.abs(s) }), s > 0 ? "right" : "left");
  }, [seekTo]);

  const setVol = useCallback((val, quiet) => {
    const el = v();
    const nv = Math.max(0, Math.min(1, Math.round(val * 100) / 100));
    setVolume(nv);
    setMuted(nv === 0);
    if (el) { el.volume = nv; el.muted = nv === 0; }
    savePrefs({ volume: nv, muted: nv === 0 });
    if (!quiet) showFlash(nv === 0 ? "mute" : "volume", `${Math.round(nv * 100)}%`);
  }, []);

  const toggleMute = useCallback(() => {
    const el = v();
    const m = !muted;
    setMuted(m);
    if (el) el.muted = m;
    if (!m && volume === 0) setVol(0.5, true);
    savePrefs({ muted: m });
    showFlash(m ? "mute" : "volume", m ? tr("Muted") : `${Math.round((volume || 0.5) * 100)}%`);
  }, [muted, volume, setVol]);

  const setSpeed = useCallback((r) => {
    const el = v();
    setRate(r);
    if (el) el.playbackRate = r;
    savePrefs({ rate: r });
    showFlash(null, `${r}×`);
  }, []);

  /** Before another <video> takes over: it goes on from here, and plays if this one was to. `asked`: play it anyway. */
  const carryOver = (asked) => {
    const el = v();
    // One that hasn't loaded, or no longer can, says it's at the start.
    const t = el?.readyState ? el.currentTime : (pendingSeek.current?.t ?? spot.current?.t);
    // Nothing has happened yet, so the next one starts as this one would have.
    if (t === undefined && !asked) return;
    pendingSeek.current = { t: t ?? resumeAt(postId), play: asked || (pendingSeek.current?.play ?? wanted.current ?? (autoPlay && access().autoplay)) };
  };

  const changeQuality = (q) => {
    setQuality(q);
    savePrefs({ quality: q });
    const target = q === "auto" ? pickAuto(sources, wrap.current) : sources.find((s) => s.height === q) || sources[0];
    setMenu(null);
    if (byKeyboard()) gear.current?.focus({ preventScroll: true });
    // The one it had: nothing to do, unless that broke off.
    if (target.url === src.url) return error ? retry() : undefined;
    carryOver();
    setSrc(target);
  };

  const toggleFull = useCallback(() => {
    const w = wrap.current;
    const el = v();
    const fill = () => setFilled((on) => !on);
    // The web view of the Android app says it can, and then leaves again at once.
    if (!isWeb || w?.classList.contains("vp-fill")) fill();
    else if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
    } else if (w?.requestFullscreen) {
      w.requestFullscreen().catch(() => {});
    } else if (w?.webkitRequestFullscreen) {
      w.webkitRequestFullscreen();
    } else if (el?.webkitEnterFullscreen) {
      el.webkitEnterFullscreen();
    } else fill();
  }, []);
  useEscape(() => setFilled(false), filled);
  const wide = !(media.height > media.width);
  useEffect(() => {
    if (!filled) return;
    document.body.classList.add("vp-filled");
    fillScreen(true, wide);
    return () => {
      document.body.classList.remove("vp-filled");
      fillScreen(false, wide);
    };
  }, [filled, wide]);
  // A wide video turns with the full screen, also on a phone that's set to stay upright.
  useEffect(() => {
    const turn = window.screen.orientation;
    if (!full || !wide || !isHandheld || !turn?.lock) return;
    turn.lock("landscape").catch(() => {});
    return () => turn.unlock();
  }, [full, wide]);

  const togglePip = useCallback(async () => {
    const el = v();
    if (!el || !document.pictureInPictureEnabled) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await el.requestPictureInPicture();
    } catch {
      /* not allowed right now */
    }
  }, []);

  const startOver = () => {
    seekTo(0);
    setResumed(0);
    v()?.play().catch(() => {});
  };

  // ---------- media events ----------
  const onLoaded = () => {
    const el = v();
    setDur(el.duration || dur);
    el.volume = volume;
    el.muted = muted;
    el.playbackRate = rate;
    setError("");
    tellPosition(el);
    if (pendingSeek.current) {
      const { t, play } = pendingSeek.current;
      pendingSeek.current = null;
      el.currentTime = t;
      if (play) el.play().catch(() => {});
      else setWaiting(false);
      return;
    }
    // Somewhere else was picked before it had loaded: that's where it starts.
    const saved = spot.current ? 0 : resumeAt(postId);
    if (spot.current) el.currentTime = spot.current.t;
    if (saved > 5 && el.duration && saved < el.duration - 10) {
      el.currentTime = saved;
      setTime(saved);
      setResumed(saved);
      setTimeout(() => setResumed(0), 7000);
    }
    if (autoPlay && access().autoplay) {
      el.play().catch((e) => {
        if (e.name !== "NotAllowedError") return; // it was paused or left before it could start
        // The browser wants a tap before sound plays; start muted instead.
        el.muted = true;
        setMuted(true);
        el.play().catch(() => {});
      });
    } else if (el.paused) setWaiting(false);
  };

  const remember = (force) => {
    if (!postId || !spot.current) return;
    const { t, d } = spot.current;
    const now = Date.now();
    if (!force && now - lastSave.current < 3000) return;
    lastSave.current = now;
    try {
      if (d && (t > d - 10 || t < 5)) localStorage.removeItem(resumeKey(postId));
      else localStorage.setItem(resumeKey(postId), String(Math.floor(t)));
    } catch {
      /* private mode */
    }
  };

  // A <video> that another quality replaced still has a last word, which no longer counts.
  const isIt = (e) => e.currentTarget === v();
  const onTime = (e) => {
    if (!isIt(e)) return;
    const el = v();
    if (!dragging) setTime(el.currentTime);
    if (el.readyState) spot.current = { t: el.currentTime, d: el.duration || dur };
    remember();
    played(el);
  };
  const onProgress = () => {
    const el = v();
    const b = el.buffered;
    let end = 0;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= el.currentTime + 0.5) end = Math.max(end, b.end(i));
    setBuffered(end);
  };
  const onEnded = () => {
    // Someone went back in it just before this arrived.
    if (!v()?.ended) return;
    setEnded(true);
    setPlaying(false);
    remember(true);
    if (next && autoNext && access().autoplay) setCountdown(8);
  };

  // Its address may have run out, so it's asked for again. Then it goes on from where it was.
  // When that's by itself, because the connection is back, it only plays if it would have.
  const retry = async (asked) => {
    setError("");
    setWaiting(true);
    carryOver(asked);
    const now = await api(`/posts/${postId}`).catch(() => null);
    if (now?.media[0]) {
      const list = sourcesOf(now.media[0]);
      setRenewed({ of: given, media: now.media[0] });
      setSrc(list.find((s) => s.height === src.height) || list[0]);
    }
    setTries((n) => n + 1);
  };
  const again = useRef(retry);
  useEffect(() => {
    again.current = retry;
  });
  useEffect(() => {
    if (!error) return;
    const back = () => again.current();
    window.addEventListener("online", back);
    return () => window.removeEventListener("online", back);
  }, [error]);

  useEffect(() => {
    if (!go) return;
    go.current = (t) => {
      seekTo(t);
      v()?.play().catch(() => {});
      wrap.current?.scrollIntoView({ behavior: glide(), block: "nearest" });
    };
    return () => { go.current = null; };
  }, [go, seekTo]);

  useNowPlaying({
    on: !!title,
    title,
    artist: by,
    picture: media.thumb_url,
    actions: {
      play: () => { setEnded(false); setCountdown(null); v()?.play().catch(() => {}); },
      pause: () => v()?.pause(),
      seekbackward: (e) => seekTo(v().currentTime - (e.seekOffset || 10)),
      seekforward: (e) => seekTo(v().currentTime + (e.seekOffset || 10)),
      seekto: (e) => seekTo(e.seekTime),
      nexttrack: next ? () => navigate(`/p/${next.id}`) : null,
    },
  });

  // Save the spot when leaving the page.
  useEffect(() => {
    const save = () => remember(true);
    window.addEventListener("pagehide", save);
    return () => { save(); window.removeEventListener("pagehide", save); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [postId]);

  // Up-next countdown.
  useEffect(() => {
    if (countdown == null) return;
    // Someone editing the post, or writing a comment or a report, stays here: moving on would lose their work.
    if (document.body.classList.contains("no-scroll") || typing(document.activeElement)) return setCountdown(null);
    if (countdown <= 0) {
      document.getElementById("vp-next-link")?.click();
      return;
    }
    const t = setTimeout(() => setCountdown(countdown - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);

  // Fullscreen and picture-in-picture state.
  useEffect(() => {
    const onFs = () => setFull(!!(document.fullscreenElement || document.webkitFullscreenElement) && (document.fullscreenElement || document.webkitFullscreenElement) === wrap.current);
    const el = video.current;
    const onPipIn = () => setPip(true);
    const onPipOut = () => setPip(false);
    document.addEventListener("fullscreenchange", onFs);
    document.addEventListener("webkitfullscreenchange", onFs);
    el?.addEventListener("enterpictureinpicture", onPipIn);
    el?.addEventListener("leavepictureinpicture", onPipOut);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      document.removeEventListener("webkitfullscreenchange", onFs);
      el?.removeEventListener("enterpictureinpicture", onPipIn);
      el?.removeEventListener("leavepictureinpicture", onPipOut);
      setPip(false);
    };
  }, [element]);

  // ---------- keyboard ----------
  useEffect(() => {
    const onKey = (e) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (typing(e.target) || document.body.classList.contains("no-scroll")) return;
      const el = v();
      if (!el) return;
      const k = e.key;
      if (slider(e.target) && SLIDES.includes(k)) return;
      const d = el.duration || dur;
      const inside = wrap.current?.contains(e.target);
      // Letters, digits and signs can be turned off in Settings.
      if (k.length === 1 && k !== " " && !access().shortcuts) return;
      // These scroll the page, unless the player is what's being used.
      if (["ArrowUp", "ArrowDown", "Home", "End"].includes(k) && !inside && !document.fullscreenElement) return;
      let handled = true;
      if (k === " " || k === "k" || k === "K") {
        // Space presses the button the keyboard is on. After a click with the mouse it plays or pauses.
        if (k === " " && e.target?.closest?.("button, a") && (!inside || byKeyboard())) return;
        toggle();
      } else if (k === "j" || k === "J") skip(-10);
      else if (k === "l" || k === "L") skip(10);
      else if (k === "ArrowLeft") skip(-5);
      else if (k === "ArrowRight") skip(5);
      else if (k === "ArrowUp") setVol(volume + 0.05);
      else if (k === "ArrowDown") setVol(volume - 0.05);
      else if (k === "m" || k === "M") toggleMute();
      else if ((k === "c" || k === "C") && media.subtitles) flipSubtitles();
      else if (k === "f" || k === "F") toggleFull();
      else if ((k === "t" || k === "T") && onTheater) onTheater(!theater);
      else if (k === "i" || k === "I") togglePip();
      else if (k === "Home") seekTo(0);
      else if (k === "End") seekTo(d);
      else if (/^[0-9]$/.test(k) && d) seekTo((Number(k) / 10) * d);
      else if (k === "," && el.paused) seekTo(el.currentTime - 1 / 30);
      else if (k === "." && el.paused) seekTo(el.currentTime + 1 / 30);
      else if (k === "<") setSpeed(SPEEDS[Math.max(0, SPEEDS.indexOf(rate) - 1)] ?? 1);
      else if (k === ">") setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(rate) + 1)] ?? 1);
      else if (k === "?") setHelp((h) => !h);
      else if (k === "Escape" && (menu || help)) { setMenu(null); setHelp(false); gear.current?.focus({ preventScroll: true }); }
      else handled = false;
      if (handled) {
        e.preventDefault();
        poke();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, skip, setVol, toggleMute, toggleFull, togglePip, seekTo, setSpeed, flipSubtitles, media.subtitles, volume, rate, dur, theater, onTheater, menu, help, poke]);

  // The keyboard goes along into the settings menu, from one list to the next, and into the help.
  useEffect(() => {
    if (menu && byKeyboard()) (menuBox.current?.querySelector('[role="menuitemradio"][aria-checked="true"]') || menuBox.current?.querySelector("button"))?.focus({ preventScroll: true });
  }, [menu]);
  useEffect(() => {
    if (help && byKeyboard()) helpBox.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [help]);
  const closeMenu = () => {
    setMenu(null);
    if (byKeyboard()) gear.current?.focus({ preventScroll: true });
  };
  const onMenuKey = (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (e.key === "ArrowLeft" && menu !== "main") { e.preventDefault(); return setMenu("main"); }
    if (!step) return;
    e.preventDefault();
    const all = [...menuBox.current.querySelectorAll("button")];
    all[(all.indexOf(document.activeElement) + step + all.length) % all.length]?.focus();
  };

  // ---------- seek bar ----------
  const timeAt = (clientX) => {
    const r = bar.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(r.width, clientX - r.left));
    return { x, t: (x / r.width) * (dur || 0), w: r.width };
  };

  const drawPreview = (t) => {
    const pv = preview.current;
    setPreviews(true);
    previewWant.current = t;
    if (!pv || !pv.readyState) return;
    if (previewBusy.current) return;
    previewBusy.current = true;
    pv.currentTime = t;
  };
  const onPreviewSeeked = () => {
    const pv = preview.current;
    const c = canvas.current;
    if (c && pv) {
      try {
        c.getContext("2d").drawImage(pv, 0, 0, c.width, c.height);
      } catch {
        /* cross-origin source: the time label still shows */
      }
    }
    previewBusy.current = false;
    if (previewWant.current != null && Math.abs(previewWant.current - pv.currentTime) > 0.25) drawPreview(previewWant.current);
  };

  const onBarMove = (e) => {
    const h = timeAt(e.clientX);
    setHover(h);
    drawPreview(h.t);
    if (dragging) setTime(h.t);
  };
  const onBarDown = (e) => {
    e.preventDefault();
    bar.current.setPointerCapture?.(e.pointerId);
    setDragging(true);
    const h = timeAt(e.clientX);
    setTime(h.t);
    setHover(h);
    drawPreview(h.t);
  };
  const onBarUp = (e) => {
    if (!dragging) return;
    setDragging(false);
    seekTo(timeAt(e.clientX).t);
    if (e.pointerType !== "mouse") setHover(null);
  };
  const onBarKey = (e) => {
    // Arrow keys are handled page-wide; keep Tab focus here useful.
    if (e.key === "PageUp") { e.preventDefault(); skip(10); }
    if (e.key === "PageDown") { e.preventDefault(); skip(-10); }
  };

  // ---------- clicks on the picture ----------
  const onSurfaceClick = (e) => {
    if (e.pointerType === "touch" || e.nativeEvent?.pointerType === "touch") return;
    if (wasHeld()) return;
    if (menu) { setMenu(null); return; }
    clearTimeout(clickTimer.current);
    if (e.detail === 2) { toggleFull(); return; }
    clickTimer.current = setTimeout(toggle, 200);
  };
  const onSurfaceTouchStart = (e) => {
    touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, many: e.touches.length > 1 };
  };
  const onSurfaceTouch = (e) => {
    // Tap shows or hides controls; double-tap on a side skips 10 seconds, and every tap after that 10 more.
    const { clientX, clientY } = e.changedTouches[0];
    const from = touch.current;
    // Scrolling the page or zooming in isn't a tap.
    if (from.many || Math.hypot(clientX - from.x, clientY - from.y) > 10) return;
    e.preventDefault();
    if (wasHeld()) return;
    if (menu) return setMenu(null);
    const r = wrap.current.getBoundingClientRect();
    const x = (clientX - r.left) / r.width;
    const side = x < 0.35 ? -1 : x > 0.65 ? 1 : 0;
    const now = Date.now();
    const last = lastTap.current;
    if (side && side === last.side && now - last.t < (last.times ? 650 : 300)) {
      const times = last.times + 1;
      lastTap.current = { t: now, side, times };
      seekTo(v().currentTime + side * 10);
      showFlash(side > 0 ? "fwd" : "rew", tr("{s} seconds", { s: times * 10 }), side > 0 ? "right" : "left");
    } else {
      lastTap.current = { t: now, side, times: 0 };
      if (showControls && playing) setActive(false);
      else poke();
    }
  };

  const pct = (n) => (dur ? `${Math.min(100, (n / dur) * 100)}%` : "0%");
  const previewSrc = sources[sources.length - 1].url;
  const hoverLeft = hover && bar.current ? Math.max(84, Math.min(hover.w - 84, hover.x)) : 0;
  const volIcon = muted || volume === 0 ? "mute" : "volume";

  return (
    <div
      ref={wrap}
      className={`vp${showControls ? " vp-active" : ""}${keyed ? " vp-keyed" : ""}${full || filled ? " vp-full" : ""}${filled ? " vp-fill" : ""}${playing ? " vp-playing" : ""}${theater ? " vp-theater" : ""}`}
      onMouseMove={poke}
      onMouseLeave={() => playing && setActive(false)}
      data-testid="video-player"
    >
      <video
        ref={video}
        key={element}
        className="vp-video"
        loop={loop}
        src={src.url}
        poster={media.thumb_url || undefined}
        playsInline
        preload="metadata"
        onLoadedMetadata={onLoaded}
        onDurationChange={(e) => setDur(e.currentTarget.duration)}
        onTimeUpdate={onTime}
        onProgress={onProgress}
        onPlay={(e) => { if (!isIt(e)) return; wanted.current = true; setPlaying(true); setEnded(false); tellPosition(v()); poke(); }}
        onPause={(e) => { if (!isIt(e)) return; wanted.current = false; setPlaying(false); remember(true); }}
        onWaiting={() => setWaiting(true)}
        onPlaying={() => setWaiting(false)}
        onCanPlay={() => setWaiting(false)}
        onEnded={onEnded}
        onVolumeChange={(e) => { setMuted(e.currentTarget.muted); }}
        onRateChange={() => tellPosition(v())}
        onError={() => { setWaiting(false); setPlaying(false); setError(tr("This video couldn't be played.")); }}
        aria-label={title || tr("Video")}
      />
      <video ref={preview} className="vp-preview-src" src={previews ? previewSrc : undefined} muted preload="metadata" onLoadedData={() => previewWant.current != null && drawPreview(previewWant.current)} onSeeked={onPreviewSeeked} aria-hidden="true" tabIndex={-1} />

      <div className="vp-surface" onClick={onSurfaceClick} onTouchStart={onSurfaceTouchStart} onTouchEnd={onSurfaceTouch} {...hold} />
      {fast && <div className="fast-mark" aria-hidden="true">{FAST}×</div>}

      {!ended && <SubtitleText text={line} />}

      {waiting && playing && <div className="vp-spinner" aria-label={tr("Loading")} />}
      {!ended && !error && !(waiting && playing) && showControls && (
        // For fingers: big enough, and in the middle. Others have the row below, and the keyboard.
        <div className="vp-middle" aria-hidden="true">
          <button tabIndex={-1} onClick={() => { skip(-10); poke(); }}><span className="vp-ten">−10</span></button>
          <button tabIndex={-1} className="main" onClick={toggle}><Icon name={playing ? "pause" : "play"} size={32} /></button>
          <button tabIndex={-1} onClick={() => { skip(10); poke(); }}><span className="vp-ten">+10</span></button>
        </div>
      )}
      {!playing && !ended && !waiting && time < 0.1 && (
        <button className="vp-bigplay" onClick={toggle} aria-label={tr("Play")}><Icon name="play" size={34} /></button>
      )}
      {flash && (
        <div key={flash.k} className={`vp-flash ${flash.side || ""}`} aria-hidden="true">
          {flash.icon === "fwd" || flash.icon === "rew" ? (
            <span className="vp-flash-skip">{flash.icon === "rew" ? "«" : "»"}</span>
          ) : flash.icon ? (
            <Icon name={flash.icon} size={30} />
          ) : null}
          {flash.text && <span className="vp-flash-text">{flash.text}</span>}
        </div>
      )}

      {resumed > 0 && (
        <div className="vp-resume" role="status">
          {tr("Picked up where you left off at {time}", { time: fmt(resumed * 1000) })}
          <button onClick={startOver}>{tr("Start over")}</button>
        </div>
      )}

      {error && (
        <div className="vp-error" role="alert">
          <span>{error}</span>
          <button className="vp-pill" onClick={() => retry(true)}><Icon name="replay" size={16} /> {tr("Try again")}</button>
        </div>
      )}

      {ended && (
        <div className="vp-end">
          {next ? (
            <div className="vp-next">
              <div className="vp-next-label">{countdown != null ? tr("Up next in {n}", { n: countdown }) : tr("Up next")}</div>
              <Link id="vp-next-link" to={`/p/${next.id}`} className="vp-next-card plain">
                <img src={next.media[0]?.thumb_url || ""} alt="" />
                <div>
                  <div className="vp-next-title">{next.title || next.caption.slice(0, 80)}</div>
                  <div className="vp-next-by">{next.author.username}</div>
                </div>
              </Link>
              <div className="vp-next-actions">
                {countdown != null && <button className="vp-pill" onClick={() => setCountdown(null)}>{tr("Cancel")}</button>}
                <button className="vp-pill" onClick={startOver}><Icon name="replay" size={16} /> {tr("Watch again")}</button>
              </div>
            </div>
          ) : (
            <button className="vp-pill big" onClick={startOver}><Icon name="replay" size={20} /> {tr("Watch again")}</button>
          )}
        </div>
      )}

      {help && (
        <div className="vp-help" onClick={() => setHelp(false)}>
          <div ref={helpBox} role="dialog" aria-label={tr("Keyboard shortcuts")} className="vp-help-card" onClick={(e) => e.stopPropagation()}>
            <div className="vp-help-head"><b>{tr("Keyboard shortcuts")}</b><button className="vp-btn" onClick={() => setHelp(false)} aria-label={tr("Close")}><Icon name="close" size={18} /></button></div>
            <dl>{SHORTCUTS.map(([k, d]) => <div key={k}><dt>{k}</dt><dd>{d}</dd></div>)}</dl>
          </div>
        </div>
      )}

      {title && (full || filled) && <div className="vp-top-title">{title}</div>}
      <div
        className="vp-chrome"
        onClick={(e) => e.stopPropagation()}
        onFocus={(e) => setKeyed(e.target.matches(":focus-visible"))}
        onKeyUp={(e) => setKeyed(e.target.matches(":focus-visible"))}
        onBlur={() => setKeyed(false)}
      >
        <div
          ref={bar}
          className={`vp-bar${dragging ? " drag" : ""}`}
          onPointerMove={onBarMove}
          onPointerDown={onBarDown}
          onPointerUp={onBarUp}
          onPointerCancel={() => { setDragging(false); setHover(null); setTime(v()?.currentTime || 0); }}
          onPointerLeave={() => !dragging && setHover(null)}
          onKeyDown={onBarKey}
          role="slider"
          tabIndex={0}
          aria-label={tr("Seek")}
          aria-valuemin={0}
          aria-valuemax={Math.round(dur)}
          aria-valuenow={Math.round(time)}
          aria-valuetext={tr("{time} of {total}", { time: fmt(time * 1000), total: fmt(dur * 1000) })}
        >
          <div className="vp-rail">
            <div className="vp-buffered" style={{ width: pct(buffered) }} />
            {hover && <div className="vp-hoverfill" style={{ width: `${hover.x}px` }} />}
            <div className="vp-played" style={{ width: pct(time) }} />
          </div>
          <div className="vp-knob" style={{ left: pct(time) }} />
          {hover && (
            <div className="vp-preview" style={{ left: hoverLeft }}>
              <canvas ref={canvas} width={160} height={90} />
              <span>{fmt(hover.t * 1000)}</span>
            </div>
          )}
        </div>

        <div className="vp-row">
          <button className="vp-btn" onClick={toggle} aria-label={playing ? tr("Pause (k)") : tr("Play (k)")} title={playing ? tr("Pause (k)") : tr("Play (k)")}>
            <Icon name={ended ? "replay" : playing ? "pause" : "play"} size={22} />
          </button>
          <button className="vp-btn vp-hide-sm" onClick={() => skip(-10)} aria-label={tr("Back 10 seconds (j)")} title={tr("Back 10 seconds (j)")}><span className="vp-ten">−10</span></button>
          <button className="vp-btn vp-hide-sm" onClick={() => skip(10)} aria-label={tr("Forward 10 seconds (l)")} title={tr("Forward 10 seconds (l)")}><span className="vp-ten">+10</span></button>
          <div className="vp-volume">
            <button className="vp-btn" onClick={toggleMute} aria-label={muted ? tr("Unmute (m)") : tr("Mute (m)")} title={muted ? tr("Unmute (m)") : tr("Mute (m)")}><Icon name={volIcon} size={21} /></button>
            {!isApple && <input
              type="range"
              className="vp-vol-slider"
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              onChange={(e) => setVol(Number(e.target.value), true)}
              aria-label={tr("Volume")}
              style={{ "--v": `${(muted ? 0 : volume) * 100}%` }}
            />}
          </div>
          <div className="vp-time"><span>{fmt(time * 1000)}</span><span className="vp-time-sep">/</span><span className="vp-time-dur">{fmt(dur * 1000)}</span></div>
          <span className="grow" />
          {rate !== 1 && <span className="vp-chip" title={tr("Playback speed")}>{rate}×</span>}
          <SubtitlesButton media={media} className="vp-btn" size={22} hint=" (c)" />
          <div className="vp-menu-wrap">
            <button ref={gear} className={`vp-btn vp-gear${menu ? " on" : ""}`} onClick={() => setMenu(menu ? null : "main")} aria-label={tr("Settings")} aria-expanded={!!menu} title={tr("Settings")}>
              <SettingsGlyph />
              {sources.length > 1 && <span className="vp-hd">{qualityLabel(src).replace("p", "")}</span>}
            </button>
            {menu && (
              <div className="vp-menu" role="menu" ref={menuBox} onKeyDown={onMenuKey}>
                {menu === "main" && (
                  <>
                    <button role="menuitem" onClick={() => setMenu("speed")}><span>{tr("Playback speed")}</span><span className="muted-in">{rate === 1 ? tr("Normal") : `${rate}×`} ›</span></button>
                    <button role="menuitem" onClick={() => setMenu("quality")}><span>{tr("Quality")}</span><span className="muted-in">{quality === "auto" ? tr("Auto ({src})", { src: qualityLabel(src) }) : qualityLabel(src)} ›</span></button>
                    <button role="menuitemcheckbox" aria-checked={loop} onClick={() => setLoop(!loop)}><span>{tr("Play again and again")}</span><span className="muted-in">{loop ? tr("On") : tr("Off")}</span></button>
                    {next && <button role="menuitemcheckbox" aria-checked={autoNext} onClick={() => { setAutoNext(!autoNext); setCountdown(null); savePrefs({ next: !autoNext }); }}><span>{tr("Go on to the next video")}</span><span className="muted-in">{autoNext ? tr("On") : tr("Off")}</span></button>}
                    <button role="menuitem" className="vp-menu-keys" onClick={() => { setMenu(null); setHelp(true); }}><span>{tr("Keyboard shortcuts")}</span><span className="muted-in">?</span></button>
                  </>
                )}
                {menu === "speed" && (
                  <>
                    <button role="menuitem" className="vp-menu-back" onClick={() => setMenu("main")}>{tr("‹ Playback speed")}</button>
                    {SPEEDS.map((s) => (
                      <button key={s} role="menuitemradio" aria-checked={rate === s} className={rate === s ? "on" : ""} onClick={() => { setSpeed(s); closeMenu(); }}>
                        <span>{s === 1 ? tr("Normal") : `${s}×`}</span>{rate === s && <Icon name="check" size={16} />}
                      </button>
                    ))}
                  </>
                )}
                {menu === "quality" && (
                  <>
                    <button role="menuitem" className="vp-menu-back" onClick={() => setMenu("main")}>{tr("‹ Quality")}</button>
                    {sources.map((s) => (
                      <button key={s.url} role="menuitemradio" aria-checked={quality === s.height} className={quality === s.height ? "on" : ""} onClick={() => changeQuality(s.height)}>
                        <span>{qualityLabel(s)}{s.height >= 720 && <sup className="vp-hd-tag">{tr("HD")}</sup>}</span>{quality === s.height && <Icon name="check" size={16} />}
                      </button>
                    ))}
                    <button role="menuitemradio" aria-checked={quality === "auto"} className={quality === "auto" ? "on" : ""} onClick={() => changeQuality("auto")}>
                      <span>{tr("Auto")}</span>{quality === "auto" && <Icon name="check" size={16} />}
                    </button>
                    {sources.length === 1 && <div className="vp-menu-note">{tr("This video has one quality.")}</div>}
                  </>
                )}
              </div>
            )}
          </div>
          {document.pictureInPictureEnabled && (
            <button className={`vp-btn vp-hide-sm${pip ? " on" : ""}`} onClick={togglePip} aria-label={tr("Picture in picture (i)")} title={tr("Picture in picture (i)")}><PipGlyph /></button>
          )}
          {onTheater && !full && !filled && (
            <button className="vp-btn vp-hide-sm" onClick={() => onTheater(!theater)} aria-label={theater ? tr("Default view (t)") : tr("Theater mode (t)")} title={theater ? tr("Default view (t)") : tr("Theater mode (t)")}><TheaterGlyph wide={theater} /></button>
          )}
          <button className="vp-btn" onClick={toggleFull} aria-label={full || filled ? tr("Exit fullscreen (f)") : tr("Fullscreen (f)")} title={full || filled ? tr("Exit fullscreen (f)") : tr("Fullscreen (f)")}><FullGlyph exit={full || filled} /></button>
        </div>
      </div>
    </div>
  );
}

// Small glyphs drawn to match the icon set's 1.75 stroke.
const G = ({ children }) => (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);
const SettingsGlyph = () => (
  <G><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></G>
);
const PipGlyph = () => (
  <G><rect x="3" y="5" width="18" height="14" rx="2" /><rect x="12" y="11" width="7" height="6" rx="1" fill="currentColor" stroke="none" /></G>
);
const TheaterGlyph = ({ wide }) => (
  <G>{wide ? <rect x="5" y="7" width="14" height="10" rx="1.5" /> : <rect x="2" y="6" width="20" height="12" rx="1.5" />}</G>
);
const FullGlyph = ({ exit }) => (
  <G>
    {exit ? (
      <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
    ) : (
      <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
    )}
  </G>
);
