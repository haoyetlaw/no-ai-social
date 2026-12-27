import { useState } from "react";
import { Link } from "react-router-dom";
import { tr, trn } from "../lib/tr";
import Icon from "./Icon";
import Modal from "./Modal";

/** Everything known about how a post was made: [{icon, title, text, warn}], strongest first. */
function clues(p) {
  const name = p.author.username;
  const out = [];
  if (p.ai_status === "disputed") {
    out.push({ icon: "flag", warn: true, title: tr("Disputed"), text: tr("Several members think AI made this. A moderator hasn't decided yet.") });
  }
  const edited = p.media.filter((m) => m.ai_label === "edited").length;
  if (edited) {
    out.push({ icon: "flag", warn: true, title: tr("Edited with AI"), text: tr("The file itself says an AI tool changed part of it, for example to take something out. It doesn't say how much.") });
  }
  if (p.ai_status === "cleared") {
    out.push({ icon: "shield", title: tr("Checked by a moderator"), text: tr("Members flagged this, and someone on our team looked at it and found no sign of AI. They can be wrong.") });
  }
  const live = p.media.filter((m) => m.captured_live).length;
  if (live) {
    out.push({
      icon: "camera",
      title: live === p.media.length ? tr("Shot on Human") : tr("Shot on Human: {live} of {n}", { live, n: p.media.length }),
      text: tr("Taken with the camera in the app, moments before it was uploaded. We can't tell what the camera was pointed at, such as a picture on another screen."),
    });
  }
  if (p.typed_live) {
    out.push({ icon: "keyboard", title: tr("Typed by hand"), text: tr("The words were typed in the app, with almost nothing pasted. We can't tell whether they were copied from somewhere else.") });
  }
  if (p.process?.length) {
    const shot = p.process.filter((s) => s.media.captured_live).length;
    out.push({
      icon: "pen",
      title: tr("How it was made"),
      text: `${trn(p.process.length, "{name} added {n} step. Nobody checked it, so have a look yourself.", "{name} added {n} steps. Nobody checked them, so have a look yourself.", { name })}${shot ? ` ${trn(shot, "{n} was shot with the camera in the app.", "{n} were shot with the camera in the app.")}` : ""}`,
    });
  }
  if (p.author.vouched) {
    out.push({ icon: "seal", title: tr("Vouched human"), text: tr("Vouched members or our team say {name} is a real person. That's about the person, not this post.", { name }) });
  }
  return out;
}

/** "What we know about this post": what each mark shows, and what it can't. */
export function ProofModal({ p, onClose }) {
  const list = clues(p);
  return (
    <Modal title={tr("What we know about this post")} onClose={onClose}>
      <div className="proof">
        {list.length > 0 ? (
          <ul>
            {list.map((c) => (
              <li key={c.title} className={c.warn ? "warn" : undefined}>
                <span className="proof-icon"><Icon name={c.icon} size={19} /></span>
                <div><b>{c.title}</b><p className="small muted">{c.text}</p></div>
              </li>
            ))}
          </ul>
        ) : (
          <p>{tr("This post has no marks. Most don't, and that doesn't mean AI made it.")}</p>
        )}
        <p className="small muted proof-foot">
          {tr("These are clues, not proof. No app can tell for certain that a person made something. <a>How this works</a>", { a: (c) => <Link to="/help/how-we-know" onClick={onClose}>{c}</Link> })}
        </p>
      </div>
    </Modal>
  );
}

/** "Edited with AI" under a post whose file says so. */
export function AiEditedNote({ p }) {
  const [open, setOpen] = useState(false);
  if (!p.media?.some((m) => m.ai_label === "edited")) return null;
  return (
    <>
      <button className="ai-edited" onClick={(e) => { e.stopPropagation(); setOpen(true); }}>
        <Icon name="flag" size={13} /> {tr("Edited with AI")}
      </button>
      {open && <ProofModal p={p} onClose={() => setOpen(false)} />}
    </>
  );
}
