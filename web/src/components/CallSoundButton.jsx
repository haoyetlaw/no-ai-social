import { useEffect, useRef, useState } from "react";
import { callSound } from "../lib/phone";
import { tr } from "../lib/tr";
import Icon from "./Icon";

const OUTPUTS = {
  speaker: { icon: "volume", label: tr("Speaker") },
  earpiece: { icon: "atEar", label: tr("Phone") },
  wired: { icon: "headphones", label: tr("Headphones") },
  bluetooth: { icon: "bluetooth", label: "Bluetooth" },
};

/**
 * Where a call is heard, in the Android app: a switch between speaker and earpiece, or a list
 * when there are headphones too. Shows nothing where there's nothing to choose.
 */
export default function CallSoundButton({ video }) {
  const [state, setState] = useState(null);
  const [open, setOpen] = useState(false);
  const sound = useRef(null);
  const start = useRef(video);
  useEffect(() => {
    const s = callSound({ video: start.current, onChange: setState });
    sound.current = s;
    return () => s.stop();
  }, []);
  const outputs = (state?.outputs || []).filter((o) => OUTPUTS[o]);
  if (outputs.length < 2) return null;
  const use = (to) => {
    setOpen(false);
    sound.current.use(to);
  };
  const { icon, label } = OUTPUTS[state.now] || OUTPUTS.speaker;
  const loud = state.now === "speaker";
  if (outputs.length === 2) {
    const other = outputs.find((o) => o !== state.now);
    return (
      <button type="button" className={loud ? "call-btn off" : "call-btn"} onClick={() => use(other)} aria-pressed={loud} aria-label={tr("Speaker")} title={loud ? tr("Turn the speaker off") : tr("Turn the speaker on")}>
        <Icon name={loud ? "volume" : icon} />
      </button>
    );
  }
  return (
    <div className="call-sound" onKeyDown={(e) => { if (open && e.key === "Escape") { e.stopPropagation(); setOpen(false); } }}>
      <button type="button" className={loud ? "call-btn off" : "call-btn"} onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} aria-label={tr("Sound: {label}", { label })} title={tr("Where you hear the call")}><Icon name={icon} /></button>
      {open && (
        <div className="call-sound-menu" role="menu" aria-label={tr("Where you hear the call")}>
          {outputs.map((o) => (
            <button key={o} type="button" role="menuitemradio" aria-checked={o === state.now} onClick={() => use(o)}>
              <Icon name={OUTPUTS[o].icon} size={20} /> <span className="grow">{OUTPUTS[o].label}</span> {o === state.now && <Icon name="check" size={16} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
