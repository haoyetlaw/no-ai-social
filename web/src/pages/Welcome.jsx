import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { redeemInvite } from "../lib/invite";
import { takeReturnPath } from "../lib/join";
import { tr } from "../lib/tr";
import Avatar from "../components/Avatar";
import AvatarEditor from "../components/AvatarEditor";
import Brand from "../components/Brand";
import Icon from "../components/Icon";
import PersonRow from "../components/PersonRow";
import { RowsSkeleton } from "../components/Skeleton";

const BIO_MAX = 150;

/** What people are into, and the tags they tend to use for it. */
const INTERESTS = [
  [tr("Photography"), "camera", ["photography", "photo", "sunset", "city", "night", "portrait", "analog"]],
  [tr("Film"), "reels", ["film", "video", "shorts", "cinema", "documentary"]],
  [tr("Writing"), "pen", ["writing", "poetry", "books", "reading", "journal"]],
  [tr("Handmade"), "hammer", ["handmade", "woodworking", "collage", "diy", "ceramics", "knitting"]],
  [tr("Music"), "music", ["music", "guitar", "piano", "song", "singing"]],
  [tr("Food"), "food", ["food", "cooking", "baking", "recipe", "coffee"]],
  [tr("Outdoors"), "mountain", ["landscape", "outside", "hiking", "forest", "coast", "nature", "travel"]],
  [tr("Art"), "palette", ["art", "drawing", "painting", "sketchbook", "illustration", "process"]],
];

function metBy({ from, asked, mutual, waiting }) {
  const who = { name: from.display_name || from.username, a: (c) => <b>{c}</b> };
  if (asked) return tr("You asked to follow <a>{name}</a>. You'll see their posts once they accept.", who);
  if (waiting) return tr("You follow <a>{name}</a> now. They asked to follow you too: you decide in Notifications.", who);
  if (mutual) return tr("You and <a>{name}</a> now follow each other.", who);
  return tr("You follow <a>{name}</a> now.", who);
}

/** Right after signing up: a face and a line about you, then people to follow. Both can be skipped. */
export default function Welcome() {
  const { settledIn } = useAuth();
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  // Whoever invited them, and what came of it (redeemInvite).
  const [friend, setFriend] = useState(null);
  useEffect(() => {
    redeemInvite().then(setFriend);
  }, []);
  const title = useRef(null);
  const go = (n) => {
    setStep(n);
    window.scrollTo(0, 0);
  };
  // Tells screen readers that the page moved on.
  useEffect(() => {
    title.current?.focus();
  }, [step]);
  const finish = () => {
    settledIn();
    navigate(takeReturnPath(), { replace: true });
  };
  const Step = step === 0 ? ProfileStep : PeopleStep;
  return (
    <main className="auth-screen single welcome">
      <section className="auth-panel">
        <div className="welcome-top">
          <Brand size={34} />
          <span className="muted small">{tr("Step {i} of 2", { i: step + 1 })}</span>
        </div>
        {friend && (
          <p className="welcome-friend" role="status">
            <Avatar user={friend.from} size={32} />
            <span>{metBy(friend)}</span>
          </p>
        )}
        <div className="auth-card glass-card fade-in" key={step}>
          <Step titleRef={title} onNext={step === 0 ? () => go(1) : finish} onBack={() => go(0)} hasFriend={!!friend && !friend.asked} />
        </div>
      </section>
    </main>
  );
}

function ProfileStep({ titleRef, onNext }) {
  const { user, setUser } = useAuth();
  const [name, setName] = useState(user.display_name);
  const [bio, setBio] = useState(user.bio);
  const [weekly, setWeekly] = useState(user.email_digest !== "off");
  const [picked, setPicked] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const file = useRef(null);
  const run = async (fn) => {
    setBusy(true);
    setError("");
    try {
      setUser(await fn());
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };
  const upload = async (blob) => {
    const form = new FormData();
    form.append("file", blob, "avatar.jpg");
    await run(() => api("/me/avatar", { method: "POST", form }));
    setPicked(null);
  };
  const changes = {
    ...(name !== user.display_name && { display_name: name }),
    ...(bio !== user.bio && { bio }),
    ...(weekly !== (user.email_digest !== "off") && { email_digest: weekly ? "weekly" : "off" }),
  };
  const changed = Object.keys(changes).length > 0;
  const save = async (e) => {
    e.preventDefault();
    if (!changed || (await run(() => api("/me", { method: "PATCH", body: changes })))) onNext();
  };
  const empty = !changed && !user.avatar_url && !user.bio;
  return (
    <form className="stack" onSubmit={save}>
      <div>
        <h1 className="auth-title" ref={titleRef} tabIndex={-1}>{tr("Welcome, {name}", { name: user.display_name || user.username })}</h1>
        <p className="muted center small">{tr("Show people there's a person here. You can change this any time.")}</p>
      </div>
      <input ref={file} type="file" accept="image/*" hidden aria-label={tr("Profile photo")} onChange={(e) => { const f = e.target.files[0]; e.target.value = ""; if (f) setPicked(f); }} />
      <button type="button" className="welcome-photo" disabled={busy} onClick={() => file.current.click()}>
        <span className="welcome-face">
          <Avatar user={user} size={104} />
          <span className="welcome-cam"><Icon name="camera" size={18} /></span>
        </span>
        <span className="strong small">{user.avatar_url ? tr("Change photo") : tr("Add a photo")}</span>
      </button>
      {picked && <AvatarEditor file={picked} onCancel={() => setPicked(null)} onSave={upload} />}
      <label className="welcome-label">{tr("Name")}<input value={name} maxLength={50} autoComplete="name" onChange={(e) => setName(e.target.value)} /></label>
      <label className="welcome-label">
        <span>{tr("About you")} <span className="muted small">{bio.length}/{BIO_MAX}</span></span>
        <textarea rows={2} maxLength={BIO_MAX} value={bio} placeholder={tr("What do you make, or like to look at?")} onChange={(e) => setBio(e.target.value)} />
      </label>
      {user.email && (
        <label className="welcome-email">
          <input type="checkbox" checked={weekly} onChange={(e) => setWeekly(e.target.checked)} />
          <span>{tr("Email me a weekly summary of what I missed.")} <span className="muted">{tr("You can turn it off any time.")}</span></span>
        </label>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      <button className={empty ? "btn" : "btn primary"} disabled={busy}>{empty ? tr("Skip for now") : tr("Continue")}</button>
    </form>
  );
}

function PeopleStep({ titleRef, onNext, onBack, hasFriend }) {
  const [liked, setLiked] = useState([]);
  const [list, setList] = useState(null);
  const [followed, setFollowed] = useState([]);
  useEffect(() => {
    const ctrl = new AbortController();
    const tags = INTERESTS.filter(([label]) => liked.includes(label)).flatMap(([, , t]) => t);
    api(`/me/suggestions${tags.length ? `?tags=${tags.join(",")}` : ""}`, { signal: ctrl.signal })
      .then(setList)
      .catch((e) => e.name !== "AbortError" && setList((old) => old || []));
    return () => ctrl.abort();
  }, [liked]);
  const toggle = (label) => setLiked((now) => (now.includes(label) ? now.filter((l) => l !== label) : [...now, label]));
  const onStatus = (u, status) => setFollowed((now) => [...now.filter((f) => f.id !== u.id), ...(status === "none" ? [] : [{ ...u, follow_status: status }])]);
  // The server leaves out people you already follow. Those you just followed go on top instead
  // of vanishing when the list changes, so a second tap can undo it.
  const people = list && [...followed.filter((f) => !list.some((u) => u.id === f.id)), ...list];
  return (
    <div className="stack">
      <div>
        <h1 className="auth-title" ref={titleRef} tabIndex={-1}>{tr("Follow a few people")}</h1>
        <p className="muted center small">{tr("Your home feed shows only people you follow, newest first. Pick what you like and we'll put those people on top.")}</p>
      </div>
      <div className="welcome-likes" role="group" aria-label={tr("What do you like?")}>
        {INTERESTS.map(([label, icon]) => (
          <button key={label} type="button" className={liked.includes(label) ? "chip on" : "chip"} aria-pressed={liked.includes(label)} onClick={() => toggle(label)}>
            <Icon name={icon} size={15} stroke={2} /> {label}
          </button>
        ))}
      </div>
      <div className="welcome-people">
        {!people && <RowsSkeleton count={4} avatar={52} />}
        {people?.length === 0 && <p className="muted center small">{tr("You're one of the first here, so there's nobody to suggest yet. Explore shows new people as they post.")}</p>}
        {people?.map((u) => <PersonRow key={u.id} user={u} compact onStatus={(s) => onStatus(u, s)} />)}
      </div>
      <button type="button" className={followed.length || hasFriend ? "btn primary" : "btn"} onClick={onNext}>
        {followed.length || hasFriend ? tr("Go to your feed") : people?.length === 0 ? tr("Look around") : tr("Skip for now")}
      </button>
      <button type="button" className="btn link small" onClick={onBack}>{tr("Back")}</button>
    </div>
  );
}
