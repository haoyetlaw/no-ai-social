import { useEffect, useState } from "react";
import Icon from "./Icon";
import Modal from "./Modal";

/** A rubber-stamp mark on photos taken live with Human's own camera. */
export function ShotStamp({ p }) {
  if (!p.shot_on_human) return null;
  return (
    <div className="shot-stamp" title="Every photo in this post was taken live in Human's camera, with no imports or edits.">
      <Icon name="seal" size={13} />
      <span>Shot on Human</span>
    </div>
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
          <strong>How it was made</strong>
          <span className="muted tiny">{p.process.length} {p.process.length === 1 ? "step" : "steps"} before the final piece</span>
        </span>
        <span className="process-go">›</span>
      </button>
      {open && <ProcessViewer p={p} onClose={() => setOpen(false)} />}
    </>
  );
}

function ProcessViewer({ p, onClose }) {
  const steps = [...p.process, ...(p.media[0] ? [{ media: p.media[0], note: "Final", final: true }] : [])];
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
    <Modal title="How it was made" onClose={onClose} wide>
      <div className="process-view">
        <div className="process-stage">
          {s.media.media_type === "video" ? (
            <video key={s.media.id} src={s.media.url} controls playsInline />
          ) : (
            <img key={s.media.id} src={s.media.url} alt={s.note || `Step ${i + 1}`} />
          )}
          {i > 0 && <button className="process-nav left" onClick={() => setI(i - 1)} aria-label="Previous step">‹</button>}
          {i < steps.length - 1 && <button className="process-nav right" onClick={() => setI(i + 1)} aria-label="Next step">›</button>}
        </div>
        <div className="process-caption">
          <span className="process-step">{s.final ? "Final" : `Step ${i + 1} of ${p.process.length}`}</span>
          {!s.final && s.note && <span className="process-note">{s.note}</span>}
        </div>
        <div className="process-timeline" role="tablist">
          {steps.map((st, j) => (
            <button key={st.media.id + j} className={j === i ? "on" : j < i ? "past" : ""} onClick={() => setI(j)} aria-label={st.final ? "Final" : `Step ${j + 1}`}>
              <img src={st.media.thumb_url || st.media.url} alt="" />
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
