import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { approve, askByScan, askWithCode, cancel, offerWithCode, readCode, requestOf } from "../lib/deviceLink";
import { myDevice } from "../lib/e2ee";
import { timeAgo } from "../lib/format";
import { live } from "../lib/live";
import Icon from "./Icon";
import { isHandheld } from "../lib/device";
import { tr } from "../lib/tr";
import Modal from "./Modal";
import { toast } from "./PostCard";

/** A code as a picture. Always dark on white, or scanners struggle in the dark theme. */
function QrCode({ text }) {
  const [path, setPath] = useState(null);
  useEffect(() => {
    let gone = false;
    import("qr").then(({ encodeQR }) => {
      if (gone) return;
      const rows = encodeQR(text, "raw", { border: 3, ecc: "low" });
      setPath({ size: rows.length, d: rows.flatMap((r, y) => r.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ""))).join("") });
    });
    return () => {
      gone = true;
    };
  }, [text]);
  if (!path) return <div className="qr skeleton" />;
  return <svg className="qr" viewBox={`0 0 ${path.size} ${path.size}`} shapeRendering="crispEdges" role="img" aria-label={tr("Code to scan with your other device")}><path d={path.d} fill="#000" /></svg>;
}

/** Finds a code in a camera picture: the browser's own reader where there is one, else ours. */
async function makeReader() {
  if (window.BarcodeDetector && (await window.BarcodeDetector.getSupportedFormats().catch(() => [])).includes("qr_code")) {
    const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    return async (video) => (await detector.detect(video)).map((c) => c.rawValue);
  }
  const { decodeQR } = await import("qr/decode.js");
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return async (video) => {
    const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    try {
      return [decodeQR(ctx.getImageData(0, 0, canvas.width, canvas.height))];
    } catch {
      return []; // no code in this picture
    }
  };
}

/** The camera, until `onText` says yes to what it read. */
function Scanner({ onText }) {
  const ref = useRef(null);
  const take = useRef(onText);
  useEffect(() => {
    take.current = onText;
  });
  const [error, setError] = useState("");
  useEffect(() => {
    let gone = false;
    let stream = null;
    let timer = null;
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error(tr("This browser can't use the camera"));
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } } });
      if (gone) return stream.getTracks().forEach((t) => t.stop());
      const video = ref.current;
      video.srcObject = stream;
      await video.play().catch(() => {});
      const read = await makeReader();
      const look = async () => {
        if (gone) return;
        const found = video.videoWidth ? await read(video).catch(() => []) : [];
        for (const text of found) if (!gone && (await take.current(text))) return;
        if (!gone) timer = setTimeout(look, 180);
      };
      look();
    })().catch((e) => !gone && setError(e.name === "NotAllowedError" ? tr("Allow camera access to scan the code") : e.name === "NotFoundError" ? tr("There's no camera on this device") : e.message || tr("Couldn't start the camera")));
    return () => {
      gone = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  if (error) return <p className="error small" role="alert">{error}</p>;
  return <div className="qr-camera"><video ref={ref} playsInline muted /><span aria-hidden="true" /></div>;
}

const WORDS = {
  new: {
    title: tr("Read your older messages"),
    show: tr("On the device that has your messages, open Human. It asks to scan this code."),
    scan: tr("On the device that has your messages, go to Settings, Where you're signed in, and choose Add a device. Then scan the code it shows."),
    wrong: tr("That code is from another new device. Scan the one on the device that has your messages"),
  },
  old: {
    title: tr("Add a device"),
    show: tr("On the new device, open Messages, choose Use your other device, and scan this code."),
    scan: tr("On the new device, open Messages and choose Use your other device. Then scan the code it shows."),
    wrong: tr("That code is from another device that has your messages. Scan the one on the new device"),
  },
};
const hasRearCamera = () => isHandheld || matchMedia("(pointer: coarse)").matches;

/**
 * Moves chat keys between two of your devices. `side` is which one this is: "new" wants them,
 * "old" has them. `code` is one that was already scanned; `start` is "show" or "scan".
 */
export default function LinkDevice({ side, code: scanned = null, start, onCode, onClose }) {
  const { user } = useAuth();
  const words = WORDS[side];
  const [mode, setMode] = useState(scanned ? "scan" : start || (hasRearCamera() ? "scan" : "show"));
  const [code, setCode] = useState(scanned); // the other device's, once scanned
  const [text, setText] = useState(""); // of the code shown here
  const [request, setRequest] = useState(null); // the device to approve
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [round, setRound] = useState(0);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    if (mode === "scan" && !code) return;
    const stop = new AbortController();
    let id = null;
    const run = async () => {
      setText("");
      if (side === "new") {
        let count;
        if (code) count = await askByScan(user, code, stop.signal);
        else {
          const shown = await askWithCode(user, stop.signal);
          id = shown.id;
          if (stop.signal.aborted) return void shown.done.catch(() => {});
          setText(shown.text);
          count = await shown.done;
        }
        id = null;
        toast(count ? tr("Your older messages can be read here now") : tr("This browser already had all your messages"));
        close.current();
      } else if (code) {
        const r = await requestOf(code);
        if (!stop.signal.aborted) setRequest(r);
      } else {
        const shown = await offerWithCode(user, stop.signal);
        id = shown.id;
        if (stop.signal.aborted) return void shown.asked.catch(() => {});
        setText(shown.text);
        const r = await shown.asked;
        id = null;
        setRequest(r);
      }
    };
    run().catch((e) => e.name !== "AbortError" && !stop.signal.aborted && setError(e.message || tr("That didn't work. Try again")));
    return () => {
      stop.abort();
      if (id) cancel(id);
    };
  }, [mode, code, side, user, round]);

  const again = () => {
    setError("");
    setRequest(null);
    setCode(null);
    setRound((n) => n + 1);
  };
  const swap = (to) => {
    again();
    setMode(to);
  };
  const onText = async (t) => {
    const c = await readCode(t);
    if (!c) return false;
    if (c.side === side) {
      setError(words.wrong);
      return false;
    }
    setError("");
    setCode(c);
    return true;
  };
  const yes = async () => {
    setBusy(true);
    try {
      await approve(user, request);
      toast(tr("{device} can read your messages now", { device: request.label || tr("The new device") }));
      close.current();
    } catch (e) {
      setRequest(null);
      setError(e.message);
      setBusy(false);
    }
  };
  const no = () => {
    cancel(request.id);
    onClose();
  };

  if (request) {
    return (
      <Modal title={tr("Approve this device?")} onClose={no}>
        <div className="backup-body link-body">
          <span className="link-device"><Icon name="devices" size={34} /></span>
          <div className="link-name">{request.label || tr("Unknown device")}</div>
          {request.since && <div className="muted small">{tr("Added to your account {since} ago", { since: timeAgo(request.since) })}</div>}
          <p>{tr("It will be able to read all the encrypted messages this device can. Only approve a device that is yours and in front of you.")}</p>
          <button type="button" className="btn primary" disabled={busy} onClick={yes}>{busy ? tr("Approving…") : tr("Approve")}</button>
          <button type="button" className="btn" disabled={busy} onClick={no}>{tr("Don't approve")}</button>
          <p className="muted small">{tr("Not yours? <a>See where you're signed in</a> and sign it out.", { a: (c) => <Link to="/settings?s=sessions" onClick={no}>{c}</Link> })}</p>
        </div>
      </Modal>
    );
  }
  const waiting = side === "new" && code && !error;
  return (
    <Modal title={words.title} onClose={onClose}>
      <div className="backup-body link-body">
        {waiting ? (
          <>
            <span className="link-device"><Icon name="devices" size={34} /></span>
            <p role="status">{tr("Now approve this device on your other one.")}</p>
          </>
        ) : (
          <>
            <p>{words[mode]}</p>
            {mode === "scan" && !code && <Scanner key={round} onText={onText} />}
            {mode === "show" && !error && (text ? <QrCode text={text} /> : <div className="qr skeleton" />)}
          </>
        )}
        {error && <p className="error small" role="alert">{error}</p>}
        {error && (mode === "show" || code) && <button type="button" className="btn" onClick={again}>{mode === "show" ? tr("Make a new code") : tr("Scan again")}</button>}
        {!waiting && <button type="button" className="linkish small" onClick={() => swap(mode === "show" ? "scan" : "show")}>{mode === "show" ? tr("Scan with this device instead") : tr("Show a code on this device instead")}</button>}
        {onCode && !waiting && <button type="button" className="linkish small muted" onClick={onCode}>{tr("I don't have it here. Enter my recovery code")}</button>}
      </div>
    </Modal>
  );
}

/** "Chrome on Windows wants your messages", on your other devices while it shows its code. */
export function LinkPrompt({ user }) {
  const [asking, setAsking] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(
    () =>
      live.on(async (ev) => {
        if (ev.type !== "device_link") return;
        if (!ev.asking) return setAsking((a) => (a?.id === ev.id ? null : a));
        const mine = await myDevice(user);
        if (mine && mine.id !== ev.asking.device_id) setAsking({ id: ev.id, label: ev.asking.label });
      }),
    [user]
  );
  useEffect(() => {
    if (!asking) return;
    const t = setTimeout(() => setAsking(null), 5 * 60_000);
    return () => clearTimeout(t);
  }, [asking]);
  if (open) return <LinkDevice side="old" start="scan" onClose={() => setOpen(false)} />;
  if (!asking) return null;
  return (
    <div className="link-prompt" role="status">
      <Icon name="devices" size={22} />
      <div className="grow">
        <div className="strong small">{asking.label || tr("A new device")} {tr("wants to read your older messages")}</div>
        <div className="muted small">{tr("Is it yours? Scan the code on its screen.")}</div>
      </div>
      <button type="button" className="btn small" onClick={() => setAsking(null)}>{tr("Not now")}</button>
      <button type="button" className="btn primary small" onClick={() => { setAsking(null); setOpen(true); }}>{tr("Scan code")}</button>
    </div>
  );
}

/** Where a code leads when it's scanned with a phone's own camera app. */
export function LinkDevicePage() {
  const [code, setCode] = useState(undefined);
  const [open, setOpen] = useState(true);
  useEffect(() => {
    const text = location.href;
    if (location.hash) history.replaceState(history.state, "", location.pathname); // works once; keep it out of the history
    readCode(text).then((c) => setCode((old) => old || c));
  }, []);
  return (
    <div className="link-page">
      <h1>{open || code === undefined ? tr("Add a device") : tr("That's it")}</h1>
      <p className="muted">{code === null ? tr("Scan the code on your other device again.") : tr("You can close this page or go on using Human.")}</p>
      <Link className="btn" to={code === null ? "/settings?s=sessions" : "/messages"}>{code === null ? tr("Open message backup") : tr("Open Messages")}</Link>
      {code && open && <LinkDevice side={code.side === "new" ? "old" : "new"} code={code} onClose={() => setOpen(false)} />}
    </div>
  );
}
