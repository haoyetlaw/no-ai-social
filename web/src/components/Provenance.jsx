import { useEffect, useState } from "react";
import Icon from "./Icon";
import Modal from "./Modal";
import { ProofModal } from "./Proof";
import { tr, trn } from "../lib/tr";

/** A rubber-stamp mark on photos taken live with Human's own camera. */
export function ShotStamp({ p }) {
  const [open, setOpen] = useState(false);
  if (!p.shot_on_human) return null;
  return (
    <>
      <button className="shot-stamp" title={tr("Taken with the camera in the app. Press to see what that shows.")} onClick={(e) => { e.stopPropagation(); setOpen(true); }}>
        <Icon name="seal" size={13} />
        <span>{tr("Shot on Human")}</span>
      </button>
      {open && <ProofModal p={p} onClose={() => setOpen(false)} />}
    </>
  );
}

/** "How it was made": a button that opens the steps behind the work. */
export function ProcessStrip({ p }) {
  const [open, setOpen] = useState(false);
  if (!p.process?.length) return null;
  return (
    <>
      <button className="process-strip" onClick={() => setOpen(true)}>
        <span className="process-thumbs">
          {p.process.slice(0, 4).map((s) => (
            <img key={s.media.id} src={s.media.thumb_url || s.media.url} alt="" />
          ))}
        </span>
        <span className="process-label">
          <strong>{tr("How it was made")}</strong>
          <span className="muted tiny">{trn(p.process.length, "{n} step before the final piece", "{n} steps before the final piece")}</span>
        </span>
        <span className="process-go">›</span>
      </button>
      {open && <ProcessViewer p={p} onClose={() => setOpen(false)} />}
    </>
  );
}

function ProcessViewer({ p, onClose }) {
  const steps = [...p.process, ...(p.media[0] ? [{ media: p.media[0], note: tr("Final"), final: true }] : [])];
  const [i, setI] = useState(0);
  const s = steps[i];
  useEffect(() => {
    const key = (e) => {
      if (e.key === "ArrowRight") setI((x) => Math.min(x + 1, steps.length - 1));
      if (e.key === "ArrowLeft") setI((x) => Math.max(x - 1, 0));
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [steps.length]);
  return (
    <Modal title={tr("How it was made")} onClose={onClose} wide>
      <div className="process-view">
        <div className="process-stage">
          {s.media.media_type === "video" ? (
            <video key={s.media.id} src={s.media.url} controls playsInline />
          ) : (
            <img key={s.media.id} src={s.media.url} alt={s.note || tr("Step {i}", { i: i + 1 })} />
          )}
          {i > 0 && <button className="process-nav left" onClick={() => setI(i - 1)} aria-label={tr("Previous step")}>‹</button>}
          {i < steps.length - 1 && <button className="process-nav right" onClick={() => setI(i + 1)} aria-label={tr("Next step")}>›</button>}
        </div>
        <div className="process-caption">
          <span className="process-step">{s.final ? tr("Final") : tr("Step {i} of {n}", { i: i + 1, n: p.process.length })}</span>
          {!s.final && s.note && <span className="process-note">{s.note}</span>}
          {s.media.captured_live && <span className="process-live"><Icon name="camera" size={13} /> {tr("Shot on Human")}</span>}
        </div>
        <div className="process-timeline" role="tablist">
          {steps.map((st, j) => (
            <button key={st.media.id + j} className={j === i ? "on" : j < i ? "past" : ""} onClick={() => setI(j)} aria-label={st.final ? tr("Final") : tr("Step {i}", { i: j + 1 })}>
              <img src={st.media.thumb_url || st.media.url} alt="" />
            </button>
          ))}
        </div>
        <p className="muted tiny">{tr("{name} added these steps. Nobody at Human checked them.", { name: p.author.username })}</p>
      </div>
    </Modal>
  );
}
