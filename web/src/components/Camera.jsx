import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import Icon from "./Icon";
import { useDialog } from "../lib/layers";
import { takeNativePhoto, prefersPhoneCamera } from "../lib/native";
import { tr } from "../lib/tr";

/**
 * Human's own camera. Right before the shutter fires it asks the server for a
 * one-time capture ticket; the photo is uploaded with that ticket and earns the
 * "Shot on Human" stamp. Files picked from the device never get one.
 */
export default function Camera(props) {
  const { onClose } = props;
  // Escape (and Android's back button) closes the camera.
  const box = useDialog(onClose);
  return prefersPhoneCamera() ? <PhoneCamera {...props} box={box} /> : <LiveCamera {...props} box={box} />;
}

/**
 * In the Android app on a plain-http server, Android won't give the page the camera, so the
 * phone's own camera app takes the shot. It still can't import or edit, so it earns the stamp.
 */
function PhoneCamera({ onShot, onClose, box }) {
  const [error, setError] = useState("");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      try {
        const file = await takeNativePhoto();
        if (!file) return onClose();
        const { ticket } = await api("/capture/ticket", { method: "POST" });
        onShot(file, ticket);
      } catch (e) {
        setError(e.message || tr("Couldn't open the camera"));
      }
    })();
  }, [onShot, onClose]);

  return (
    <div className="camera" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={tr("Camera")}>
      <div className="camera-top">
        <button className="camera-x" onClick={onClose} aria-label={tr("Close camera")}>✕</button>
        <span className="camera-title">{tr("Shot on Human")}</span>
        <span />
      </div>
      <div className="camera-view">
        <p className="camera-error">{error || tr("Opening the camera…")}</p>
      </div>
    </div>
  );
}

function LiveCamera({ onShot, onClose, box }) {
  const video = useRef(null);
  const [stream, setStream] = useState(null);
  const [facing, setFacing] = useState("environment");
  const [error, setError] = useState("");
  const [flash, setFlash] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    let current = null;
    if (!navigator.mediaDevices?.getUserMedia) {
      setError(tr("This browser can't open the camera. Try Chrome or Safari on your phone."));
      return;
    }
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1920 } }, audio: false })
      .then((s) => {
        if (!live) return s.getTracks().forEach((t) => t.stop());
        current = s;
        setStream(s);
        setError("");
        if (video.current) video.current.srcObject = s;
      })
      .catch(() => setError(tr("Allow camera access to take a photo here.")));
    return () => {
      live = false;
      current?.getTracks().forEach((t) => t.stop());
    };
  }, [facing]);

  const shoot = async () => {
    const v = video.current;
    if (!v || !v.videoWidth || busy) return;
    setBusy(true);
    setFlash(true);
    setTimeout(() => setFlash(false), 180);
    try {
      const { ticket } = await api("/capture/ticket", { method: "POST" });
      const canvas = document.createElement("canvas");
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext("2d");
      if (facing === "user") {
        ctx.translate(canvas.width, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(v, 0, 0);
      const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.92));
      const file = new File([blob], `human-${Date.now()}.jpg`, { type: "image/jpeg" });
      onShot(file, ticket);
    } catch (e) {
      setError(e.message || tr("Couldn't take the photo"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="camera" ref={box} tabIndex={-1} role="dialog" aria-modal="true" aria-label={tr("Camera")}>
      <div className="camera-top">
        <button className="camera-x" onClick={onClose} aria-label={tr("Close camera")}>✕</button>
        <span className="camera-title">{tr("Shot on Human")}</span>
        <button className="camera-x" onClick={() => setFacing(facing === "user" ? "environment" : "user")} aria-label={tr("Flip camera")}>⟲</button>
      </div>
      <div className="camera-view">
        {error ? (
          <p className="camera-error">{error}</p>
        ) : (
          <video ref={video} autoPlay playsInline muted className={facing === "user" ? "mirror" : ""} />
        )}
        {flash && <div className="camera-flash" />}
        <div className="camera-frame" aria-hidden />
      </div>
      <div className="camera-bottom">
        <p className="camera-note"><Icon name="seal" size={14} /> {tr("Taken here, live. No filters, no edits, no imports.")}</p>
        <button className="shutter" onClick={shoot} disabled={!stream || busy || !!error} aria-label={tr("Take photo")} />
      </div>
    </div>
  );
}
