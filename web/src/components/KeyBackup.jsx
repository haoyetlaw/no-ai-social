import { useEffect, useState } from "react";
import { useAuth } from "../lib/auth";
import { newCode, restoreBackup, startBackup, stopBackup, useKeyBackup } from "../lib/keyBackup";
import { timeAgo } from "../lib/format";
import { tr, trn } from "../lib/tr";
import { download } from "./Chat";
import { ask } from "./Dialogs";
import Icon from "./Icon";
import LinkDevice from "./LinkDevice";
import Modal from "./Modal";
import { toast } from "./PostCard";

/** Shows a new recovery code, and turns the backup on once the person says they kept it. */
function NewCode({ user, replaces, onClose }) {
  const [code, setCode] = useState("");
  const [kept, setKept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let gone = false;
    newCode().then((c) => !gone && setCode(c)).catch(() => !gone && setError(tr("Encryption couldn't load. Check your connection and try again")));
    return () => {
      gone = true;
    };
  }, []);
  const copy = () =>
    Promise.resolve(navigator.clipboard?.writeText(code) ?? Promise.reject())
      .then(() => toast(tr("Copied. Paste it somewhere safe")))
      .catch(() => toast(tr("Couldn't copy. Select the code and copy it yourself")));
  const saveFile = async () => {
    const text = tr("Human recovery code for @{name}\n\n{code}\n\nEnter it on a new phone or browser to read your older messages.\nKeep it private. Nobody at Human will ever ask you for it.\n", { name: user.username, code });
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    await download(url, tr("human-recovery-code.txt"));
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const turnOn = async () => {
    setBusy(true);
    setError("");
    try {
      await startBackup(user, code, replaces);
      toast(tr("Message backup is on"));
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title={tr("Your recovery code")}
      onClose={onClose}
      footer={
        <div className="stack">
          <label className="backup-kept">
            <input type="checkbox" checked={kept} disabled={!code} onChange={(e) => setKept(e.target.checked)} />
            <span>{tr("I've saved my code somewhere safe")}</span>
          </label>
          <button type="button" className="btn primary" disabled={!kept || busy} onClick={turnOn}>{busy ? tr("Turning on…") : tr("Turn on backup")}</button>
          {error && <p className="error small" role="alert">{error}</p>}
        </div>
      }
    >
      <div className="backup-body">
        <p>{tr("On a new phone or browser, enter this code to read your older encrypted messages.")}</p>
        <code className="backup-code" aria-label={tr("Recovery code")}>{code ? code.split("-").map((g, i) => <span key={i}>{g}{i < 6 && <i>-</i>}</span>) : "…"}</code>
        <div className="row gap center-row">
          <button type="button" className="btn small" disabled={!code} onClick={copy}><Icon name="note" size={16} /> {tr("Copy")}</button>
          <button type="button" className="btn small" disabled={!code} onClick={saveFile}><Icon name="download" size={16} /> {tr("Save as file")}</button>
        </div>
        <ul className="backup-facts muted small">
          <li>{tr("Keep it in a password manager or on paper. We never see it, so we can't look it up or reset it.")}</li>
          <li>{tr("Don't share it. Someone who has it and can sign in to your account can read your messages.")}</li>
        </ul>
      </div>
    </Modal>
  );
}

function EnterCode({ user, onLost, onScan, onClose }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const found = await restoreBackup(user, code);
      toast(found ? tr("Your older messages can be read here now") : tr("This browser is now part of your backup"));
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={tr("Read your older messages")} onClose={onClose}>
      <form className="backup-body" onSubmit={submit}>
        <p>{tr("Enter the recovery code you saved when you turned on message backup.")}</p>
        <label className="stack-tight">
          <span className="small strong">{tr("Recovery code")}</span>
          <textarea className="backup-input" rows={2} autoFocus value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => e.key === "Enter" && code.trim() && !busy && submit(e)} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} />
        </label>
        {error && <p className="error small" role="alert">{error}</p>}
        <button className="btn primary" disabled={!code.trim() || busy}>{busy ? tr("Restoring…") : tr("Restore messages")}</button>
        <button type="button" className="linkish small" onClick={onScan}>{tr("Use my other device instead")}</button>
        <button type="button" className="linkish small muted" onClick={onLost}>{tr("I lost my code")}</button>
      </form>
    </Modal>
  );
}

/**
 * The popups, and the ways from one to the other. `open` is "new" (make a code), "enter" (type
 * it), "get" (keys from another device), "give" (keys to another device) or null.
 */
function BackupDialogs({ user, backup, open, setOpen }) {
  const lost = async () => {
    const ok = await ask(tr("Start a new backup?"), {
      body: tr("Without the code, the old backup can't be opened by anyone, including us. A new one replaces it and covers the messages this browser can read. If you still have your old phone or browser, do this there instead, so nothing is lost."),
      confirm: tr("Start a new backup"),
      danger: true,
    });
    if (ok) setOpen("new");
  };
  if (open === "new") return <NewCode user={user} replaces={backup?.id || null} onClose={() => setOpen(null)} />;
  if (open === "enter") return <EnterCode user={user} onLost={lost} onScan={() => setOpen("get")} onClose={() => setOpen(null)} />;
  if (open === "get") return <LinkDevice side="new" onCode={backup && (() => setOpen("enter"))} onClose={() => setOpen(null)} />;
  if (open === "give") return <LinkDevice side="old" onClose={() => setOpen(null)} />;
  return null;
}

/** Message backup in Settings. */
export function BackupCard() {
  const { user } = useAuth();
  const { state, backup, fresh } = useKeyBackup(user);
  const [open, setOpen] = useState(null);
  const fail = (e) => toast(e.message);
  const replace = async () => {
    const ok = await ask(tr("Make a new recovery code?"), {
      body: tr("Your current code stops working. Your other devices stay readable, but enter the new code on each of them so the backup keeps covering them."),
      confirm: tr("Make a new code"),
    });
    if (ok) setOpen("new");
  };
  const turnOff = async () => {
    const ok = await ask(tr("Turn off message backup?"), {
      body: tr("The backup is deleted and its code stops working. If you lose this device, you lose the messages only it can read."),
      confirm: tr("Turn off"),
      danger: true,
    });
    if (ok) await stopBackup(user, backup.id).catch(fail);
  };
  return (
    <>
      <h3 className="settings-sub" id="set-backup"><Icon name="replay" size={18} /> {tr("Message backup")}</h3>
      <p className="muted small">{tr("Lets you read older encrypted messages on a new phone or browser. The backup is locked with a code only you have, so we can't open it.")}</p>
      <div className="card list-card">
        <div className="setting-row backup-row">
          <div className="session-icon" aria-hidden="true"><Icon name={state === "on" ? "ok" : "key"} size={18} /></div>
          <div className="grow">
            {state === null && <div className="muted">{tr("Checking…")}</div>}
            {state === "off" && (
              <>
                <div className="strong">{tr("Off")}</div>
                <div className="muted small">{tr("If you lose this device, its encrypted messages are lost too. A backup keeps them safe.")}</div>
              </>
            )}
            {state === "locked" && (
              <>
                <div className="strong">{tr("On, but not on this browser")}</div>
                <div className="muted small">{tr("Approve this browser from another device, or enter your recovery code, to read older messages here.")}</div>
              </>
            )}
            {state === "on" && (
              <>
                <div className="strong">{tr("On")} <span className="pill ok">{tr("This browser is included")}</span></div>
                <div className="muted small">{tr("Started {when}", { when: timeAgo(backup.created_at) })} · {trn(backup.keys.length, "{n} key saved", "{n} keys saved")}</div>
              </>
            )}
          </div>
          <div className="backup-buttons">
            {state === "off" && <button type="button" className="btn primary small" onClick={() => setOpen("new")}>{tr("Turn on")}</button>}
            {state === "locked" && <button type="button" className="btn primary small" onClick={() => setOpen("enter")}>{tr("Enter code")}</button>}
            {state === "on" && <button type="button" className="btn small" onClick={replace}>{tr("New code")}</button>}
            {(state === "on" || state === "locked") && <button type="button" className="btn small" onClick={turnOff}>{tr("Turn off")}</button>}
          </div>
        </div>
        <div className="setting-row backup-row">
          <div className="session-icon" aria-hidden="true"><Icon name="devices" size={18} /></div>
          <div className="grow">
            <div className="strong">{tr("Your other devices")}</div>
            <div className="muted small">{fresh ? tr("Get your older messages from a phone or browser that has them. You scan a code, and there's nothing to type.") : tr("Let a new phone or browser read the messages this one can. You scan a code, and there's nothing to type.")}</div>
          </div>
          <div className="backup-buttons">
            {fresh && <button type="button" className="btn primary small" onClick={() => setOpen("get")}>{tr("Get messages")}</button>}
            <button type="button" className="btn small" onClick={() => setOpen("give")}>{tr("Add a device")}</button>
          </div>
        </div>
      </div>
      <BackupDialogs user={user} backup={backup} open={open} setOpen={setOpen} />
    </>
  );
}

/** A reminder above your chats: get your older messages, or set a backup up. Goes away for good when dismissed. */
export function BackupNudge({ user, encrypted }) {
  const { state, backup, fresh } = useKeyBackup(user);
  const [open, setOpen] = useState(null);
  const key = `backup-nudge:${user.id}:${backup?.id || (fresh ? "new" : "off")}`;
  const [, setHidden] = useState(0);
  const wanted = fresh || (state === "off" && encrypted);
  const dismiss = () => {
    localStorage.setItem(key, "1");
    setHidden((n) => n + 1);
  };
  return (
    <>
      {wanted && localStorage.getItem(key) !== "1" && (
        <div className="backup-nudge">
          <Icon name="key" size={18} />
          <div className="grow">
            <div className="strong small">{fresh ? tr("Read your older messages here") : tr("Keep your messages if you lose this device")}</div>
            <button type="button" className="linkish small" onClick={() => setOpen(fresh ? "get" : "new")}>{fresh ? tr("Use your other device") : tr("Turn on message backup")}</button>
            {state === "locked" && <> <span className="muted small">{tr("or")}</span> <button type="button" className="linkish small" onClick={() => setOpen("enter")}>{tr("Enter your recovery code")}</button></>}
          </div>
          <button type="button" className="icon-btn" aria-label={tr("Dismiss")} onClick={dismiss}><Icon name="close" size={16} /></button>
        </div>
      )}
      <BackupDialogs user={user} backup={backup} open={open} setOpen={setOpen} />
    </>
  );
}
