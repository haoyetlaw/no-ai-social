import { useEffect, useRef, useState } from "react";
import { DevLink, EmailStatus } from "./EmailPages";
import { Link, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { timeAgo } from "../lib/format";
import Avatar from "../components/Avatar";
import AvatarEditor from "../components/AvatarEditor";
import UserRow from "../components/UserRow";
import { getLimit, minutesToday, setLimit } from "../components/CalmTime";
import { ask } from "../components/Dialogs";
import { RowsSkeleton } from "../components/Skeleton";
import { BadgeSettings } from "../components/Badges";
import E2eeDevices from "../components/E2eeDevices";

const SECTIONS = [
  ["profile", "Edit profile"],
  ["account", "Sign-in details"],
  ["badges", "Badges"],
  ["privacy", "Privacy"],
  ["notifications", "Notifications"],
  ["time", "Your time"],
  ["people", "Blocked and muted"],
  ["sessions", "Where you're signed in"],
  ["data", "Your data"],
];

export default function Settings() {
  const { user, signOut } = useAuth();
  const [params, setParams] = useSearchParams();
  const section = SECTIONS.some(([k]) => k === params.get("s")) ? params.get("s") : "profile";
  const go = (k) => setParams({ s: k }, { replace: true });

  return (
    <div className="page settings-page">
      <h1 className="large-title">Settings</h1>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {SECTIONS.map(([k, label]) => (
            <button key={k} className={section === k ? "on" : ""} aria-current={section === k ? "page" : undefined} onClick={() => go(k)}>
              {label}
            </button>
          ))}
          <Link className="settings-admin settings-help" to="/help">Help and support →</Link>
          {user.role === "admin" && <Link className="settings-admin" to="/admin">Admin dashboard →</Link>}
          <div className="settings-nav-foot">
            <button className="link danger-text" onClick={() => signOut(false)}>Log out</button>
          </div>
        </nav>
        <section className="settings-panel" key={section}>
          {section === "profile" && <ProfileSection />}
          {section === "account" && <AccountSection />}
          {section === "badges" && <BadgeSettings />}
          {section === "privacy" && <PrivacySection />}
          {section === "notifications" && <NotificationSection />}
          {section === "time" && <TimeSettings />}
          {section === "people" && <PeopleSection />}
          {section === "sessions" && <SessionSection />}
          {section === "data" && <DataSection />}
        </section>
      </div>
    </div>
  );
}

/* ---------- shared bits ---------- */

function useSaver() {
  const { setUser } = useAuth();
  const [state, setState] = useState({ busy: false, msg: "", error: "" });
  const run = async (fn, done = "Saved") => {
    setState({ busy: true, msg: "", error: "" });
    try {
      const me = await fn();
      if (me && me.id) setUser(me);
      setState({ busy: false, msg: done, error: "" });
      return true;
    } catch (e) {
      setState({ busy: false, msg: "", error: e.message });
      return false;
    }
  };
  return [state, run];
}

function Status({ state }) {
  return (
    <>
      {state.msg && <span className="saved-tick">✓ {state.msg}</span>}
      {state.error && <p className="error">{state.error}</p>}
    </>
  );
}

function Head({ title, children }) {
  return (
    <header className="settings-head">
      <h2>{title}</h2>
      {children && <p className="muted">{children}</p>}
    </header>
  );
}

function Toggle({ title, hint, checked, onChange, disabled }) {
  return (
    <div className="setting-row">
      <div className="grow">
        <div className="strong">{title}</div>
        {hint && <div className="muted small">{hint}</div>}
      </div>
      <label className="switch">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span />
      </label>
    </div>
  );
}

function Choice({ title, hint, value, options, onChange, disabled }) {
  return (
    <div className="setting-row column">
      <div>
        <div className="strong">{title}</div>
        {hint && <div className="muted small">{hint}</div>}
      </div>
      <div className="segmented" role="radiogroup" aria-label={title}>
        {options.map(([v, label]) => (
          <button key={v} role="radio" aria-checked={value === v} className={value === v ? "on" : ""} disabled={disabled} onClick={() => onChange(v)}>
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

/* ---------- Edit profile ---------- */

function ProfileSection() {
  const { user } = useAuth();
  const [f, setF] = useState({
    display_name: user.display_name,
    bio: user.bio,
    website: user.website || "",
    pronouns: user.pronouns || "",
    gender: user.gender || "",
  });
  const [state, run] = useSaver();
  const fileRef = useRef(null);
  const [picked, setPicked] = useState(null);
  const upload = async (blob) => {
    const form = new FormData();
    form.append("file", blob, "avatar.jpg");
    if (await run(() => api("/me/avatar", { method: "POST", form }), "Photo updated")) setPicked(null);
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });

  return (
    <>
      <Head title="Edit profile">This is what people see on your profile.</Head>
      <div className="card setting-photo">
        <Avatar user={user} size={72} />
        <div className="grow">
          <div className="strong">@{user.username}</div>
          <div className="muted">{user.display_name}</div>
        </div>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { const file = e.target.files[0]; e.target.value = ""; if (file) setPicked(file); }} />
        <button className="btn primary" disabled={state.busy} onClick={() => fileRef.current.click()}>Change photo</button>
        {user.avatar_url && <button className="btn" disabled={state.busy} onClick={() => run(() => api("/me/avatar", { method: "DELETE" }), "Photo removed")}>Remove</button>}
      </div>
      {picked && <AvatarEditor file={picked} onCancel={() => setPicked(null)} onSave={upload} />}

      <form className="card stack" onSubmit={(e) => { e.preventDefault(); run(() => api("/me", { method: "PATCH", body: f })); }}>
        <label>Name<input value={f.display_name} maxLength={50} onChange={set("display_name")} /></label>
        <div className="two-col">
          <label>Pronouns<input value={f.pronouns} maxLength={30} placeholder="e.g. she/her" onChange={set("pronouns")} /></label>
          <label>Website<input value={f.website} maxLength={100} placeholder="yoursite.com" onChange={set("website")} /></label>
        </div>
        <label>
          Gender <span className="muted small">Only you can see this</span>
          <select value={f.gender} onChange={set("gender")}>
            <option value="">Not set</option>
            <option value="female">Female</option>
            <option value="male">Male</option>
            <option value="nonbinary">Non-binary</option>
            <option value="other">Something else</option>
            <option value="prefer_not">Prefer not to say</option>
          </select>
        </label>
        <label>
          Bio <span className="muted small">{f.bio.length}/150</span>
          <textarea rows={3} maxLength={150} value={f.bio} onChange={set("bio")} />
        </label>
        <div className="row gap">
          <button className="btn primary" disabled={state.busy}>Save profile</button>
          <Link className="btn" to={`/${user.username}`}>View profile</Link>
          <Status state={state} />
        </div>
      </form>
    </>
  );
}

/* ---------- Sign-in details ---------- */

function AccountSection() {
  const { user } = useAuth();
  const [open, setOpen] = useState(null);
  const rows = [
    ["username", "Username", `@${user.username}`],
    ["email", "Email", user.email || "Not added"],
    ["phone", "Phone number", user.phone || "Not added"],
    ["password", "Password", user.has_password ? "••••••••" : "Not set. You sign in another way"],
  ];
  return (
    <>
      <Head title="Sign-in details">Change how you sign in. We'll ask for your password before changing anything important.</Head>
      <div className="card list-card">
        {rows.map(([k, label, value]) => (
          <div key={k} className={`cred-row ${open === k ? "open" : ""}`}>
            <button className="cred-summary" aria-expanded={open === k} onClick={() => setOpen(open === k ? null : k)}>
              <span className="cred-label">{label}</span>
              <span className="cred-value">{value}{k === "email" && <> <EmailStatus /></>}</span>
              <span className="cred-edit">{open === k ? "Close" : "Change"}</span>
            </button>
            {open === k && (
              <div className="cred-body">
                {k === "username" && <UsernameForm done={() => setOpen(null)} />}
                {k === "email" && <EmailForm done={() => setOpen(null)} />}
                {k === "phone" && <PhoneForm done={() => setOpen(null)} />}
                {k === "password" && <PasswordForm done={() => setOpen(null)} />}
              </div>
            )}
          </div>
        ))}
        <div className="cred-row">
          <div className="cred-summary static">
            <span className="cred-label">Google</span>
            <span className="cred-value">{user.google_linked ? "Linked" : "Not linked"}</span>
            <span />
          </div>
        </div>
      </div>
    </>
  );
}

function PasswordField({ value, onChange, label = "Current password" }) {
  const { user } = useAuth();
  if (!user.has_password) return null;
  return (
    <label>{label}<input type="password" autoComplete="current-password" value={value} onChange={(e) => onChange(e.target.value)} required /></label>
  );
}

function UsernameForm({ done }) {
  const { user } = useAuth();
  const [name, setName] = useState(user.username);
  const [state, run] = useSaver();
  return (
    <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api("/me", { method: "PATCH", body: { username: name } }))) done(); }}>
      <label>New username<input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} autoFocus /></label>
      <p className="muted small">Your old links will stop working. Letters, numbers, dots and underscores only.</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy || name === user.username}>Change username</button><Status state={state} /></div>
    </form>
  );
}

function EmailForm({ done }) {
  const { user } = useAuth();
  const [email, setEmail] = useState(user.email || "");
  const [pw, setPw] = useState("");
  const [devLink, setDevLink] = useState("");
  const [state, run] = useSaver();
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        let link = "";
        const ok = await run(async () => {
          const me = await api("/me/email", { method: "POST", body: { email, password: pw } });
          link = me.dev_email_link || "";
          return me;
        }, "Saved. Check your inbox for a link to confirm it");
        setDevLink(link);
        if (ok && !link) setTimeout(done, 2500);
      }}
    >
      <label>New email<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus required /></label>
      <PasswordField value={pw} onChange={setPw} />
      <p className="muted small">We'll send a link to the new address. Until you open it, it shows as not verified.</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy}>Change email</button><Status state={state} /></div>
      <DevLink link={devLink} label="Confirm the new email" />
    </form>
  );
}

function PhoneForm({ done }) {
  const { user } = useAuth();
  const [phone, setPhone] = useState(user.phone || "");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(null);
  const [state, run] = useSaver();
  const send = () => run(async () => { const r = await api("/me/phone/start", { method: "POST", body: { phone } }); setSent(r); }, "Code sent");
  const verify = async () => { if (await run(() => api("/me/phone/verify", { method: "POST", body: { phone, code } }), "Phone number saved")) done(); };
  return (
    <div className="stack">
      {!sent ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <label>Phone number<input type="tel" placeholder="+60123456789" value={phone} onChange={(e) => setPhone(e.target.value)} autoFocus required /></label>
          <div className="row gap">
            <button className="btn primary" disabled={state.busy}>Send code</button>
            {user.phone && <button type="button" className="btn" disabled={state.busy} onClick={async () => { if (await run(() => api("/me/phone", { method: "DELETE" }), "Removed")) done(); }}>Remove number</button>}
            <Status state={state} />
          </div>
        </form>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); verify(); }}>
          <label>Code we sent to {phone}<input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus required /></label>
          {sent.dev_code && <p className="muted small">Test mode: your code is <b>{sent.dev_code}</b></p>}
          <div className="row gap">
            <button className="btn primary" disabled={state.busy || code.length !== 6}>Confirm</button>
            <button type="button" className="btn" onClick={() => { setSent(null); setCode(""); }}>Use a different number</button>
            <Status state={state} />
          </div>
        </form>
      )}
    </div>
  );
}

function PasswordForm({ done }) {
  const { user } = useAuth();
  const [f, setF] = useState({ current: "", next: "", again: "" });
  const [state, run] = useSaver();
  const mismatch = f.again && f.next !== f.again;
  return (
    <form className="stack" onSubmit={async (e) => {
      e.preventDefault();
      if (mismatch) return;
      if (await run(() => api("/me/password", { method: "POST", body: { current_password: f.current, new_password: f.next } }), "Password changed. Other devices were signed out")) {
        setF({ current: "", next: "", again: "" });
        setTimeout(done, 1500);
      }
    }}>
      <PasswordField value={f.current} onChange={(v) => setF({ ...f, current: v })} />
      <label>{user.has_password ? "New password" : "Password"}<input type="password" autoComplete="new-password" minLength={8} value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required /></label>
      <label>Type it again<input type="password" autoComplete="new-password" value={f.again} onChange={(e) => setF({ ...f, again: e.target.value })} required /></label>
      {mismatch && <p className="error">The passwords don't match</p>}
      <p className="muted small">At least 8 characters. Changing it signs you out everywhere else.</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy || mismatch}>{user.has_password ? "Change password" : "Set password"}</button><Status state={state} /></div>
    </form>
  );
}

/* ---------- Privacy ---------- */

function PrivacySection() {
  const { user } = useAuth();
  const [state, run] = useSaver();
  const save = (patch) => run(() => api("/me", { method: "PATCH", body: patch }));
  return (
    <>
      <Head title="Privacy">Decide who can see you and reach you.</Head>
      <div className="card list-card">
        <Toggle
          title="Private account"
          hint="Only people you approve see your posts, followers and following. Switching to public approves everyone waiting."
          checked={user.is_private}
          disabled={state.busy}
          onChange={(v) => save({ is_private: v })}
        />
        <Choice
          title="Who can message you"
          hint="People you already chat with can always reply."
          value={user.dm_policy}
          disabled={state.busy}
          options={[["everyone", "Everyone"], ["following", "People I follow"], ["none", "No one new"]]}
          onChange={(v) => save({ dm_policy: v })}
        />
        <Choice
          title="Who can comment on your posts"
          value={user.comment_policy}
          disabled={state.busy}
          options={[["everyone", "Everyone"], ["followers", "My followers"]]}
          onChange={(v) => save({ comment_policy: v })}
        />
        <Choice
          title="Who can tag and credit you"
          value={user.tag_policy}
          disabled={state.busy}
          options={[["everyone", "Everyone"], ["following", "People I follow"], ["none", "No one"]]}
          onChange={(v) => save({ tag_policy: v })}
        />
        <Toggle
          title="Hide like counts"
          hint="Others won't see how many likes your posts get. You still will."
          checked={user.hide_like_counts}
          disabled={state.busy}
          onChange={(v) => save({ hide_like_counts: v })}
        />
      </div>
      <Status state={state} />
      {user.is_private && <FollowRequests />}
    </>
  );
}

function FollowRequests() {
  const [list, setList] = useState(null);
  const load = () => api("/me/follow-requests").then(setList);
  useEffect(() => { load(); }, []);
  const act = async (u, action) => {
    await api(`/me/follow-requests/${u.username}/${action}`, { method: "POST" });
    load();
  };
  return (
    <>
      <h3 className="settings-sub">Follow requests</h3>
      <div className="card">
        {!list && <RowsSkeleton count={3} avatar={40} />}
        {list?.length === 0 && <p className="muted">No requests right now.</p>}
        {list?.map((u) => (
          <UserRow key={u.id} user={u}>
            <button className="btn primary small" onClick={() => act(u, "accept")}>Confirm</button>
            <button className="btn small" onClick={() => act(u, "decline")}>Delete</button>
          </UserRow>
        ))}
      </div>
    </>
  );
}

/* ---------- Notifications ---------- */

const NOTIFY = [
  ["Your posts", [["like", "Likes"], ["comment", "Comments"], ["reply", "Replies to your comments"], ["comment_like", "Likes on your comments"], ["repost", "Reposts"]]],
  ["People", [["follow", "New followers"], ["follow_request", "Follow requests"], ["follow_accept", "Accepted requests"], ["vouch", "Vouches"]]],
  ["Mentions and credits", [["mention", "Mentions"], ["tag", "Tags in posts"], ["credit", "Credit requests"], ["credit_accept", "Accepted credits"]]],
];

function NotificationSection() {
  const { user } = useAuth();
  const [state, run] = useSaver();
  const off = new Set(user.notify_off || []);
  const flip = (k, on) => {
    const next = new Set(off);
    if (on) next.delete(k); else next.add(k);
    run(() => api("/me", { method: "PATCH", body: { notify_off: [...next] } }));
  };
  return (
    <>
      <Head title="Notifications">Pick what's worth interrupting you for. Turned-off kinds never arrive.</Head>
      {NOTIFY.map(([group, kinds]) => (
        <div key={group}>
          <h3 className="settings-sub">{group}</h3>
          <div className="card list-card">
            {kinds.map(([k, label]) => (
              <Toggle key={k} title={label} checked={!off.has(k)} disabled={state.busy} onChange={(v) => flip(k, v)} />
            ))}
          </div>
        </div>
      ))}
      <Status state={state} />
    </>
  );
}

/* ---------- Your time ---------- */

function TimeSettings() {
  const [limit, setL] = useState(getLimit);
  const choose = (m) => {
    setLimit(m);
    setL(m);
  };
  const used = minutesToday();
  return (
    <>
      <Head title="Your time">
        Human has no algorithm trying to keep you here. If you'd like a nudge, pick a daily limit and we'll tell you when you pass it.
      </Head>
      <div className="card stack">
        <div className="time-today">
          <span className="time-big">{used < 1 ? "<1" : used}</span>
          <span className="muted">{used === 1 ? "minute" : "minutes"} here today on this device</span>
        </div>
        <div className="segmented" role="radiogroup" aria-label="Daily reminder">
          {[0, 15, 30, 45, 60].map((m) => (
            <button key={m} role="radio" aria-checked={limit === m} className={limit === m ? "on" : ""} onClick={() => choose(m)}>
              {m ? `${m} min` : "Off"}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

/* ---------- Blocked and muted ---------- */

function PeopleSection() {
  return (
    <>
      <Head title="Blocked and muted" />
      <PeopleList
        title="Blocked"
        path="/me/blocked"
        empty="You haven't blocked anyone."
        hint="Blocked people can't find your profile, see your posts or message you."
        action="Unblock"
        undo={(u) => api(`/users/${u.username}/block`, { method: "DELETE" })}
      />
      <PeopleList
        title="Muted"
        path="/me/muted"
        empty="You haven't muted anyone."
        hint="You won't see posts or stories from muted accounts. They aren't told."
        action="Unmute"
        undo={(u) => api(`/users/${u.username}/mute`, { method: "DELETE" })}
      />
    </>
  );
}

function PeopleList({ title, path, empty, hint, action, undo }) {
  const [list, setList] = useState(null);
  useEffect(() => {
    api(path).then(setList).catch(() => setList([]));
  }, [path]);
  const remove = async (u) => {
    await undo(u);
    setList((l) => l.filter((x) => x.id !== u.id));
  };
  return (
    <>
      <h3 className="settings-sub">{title}</h3>
      <div className="card">
        <p className="muted small">{hint}</p>
        {!list && <RowsSkeleton count={3} avatar={40} />}
        {list?.length === 0 && <p className="muted">{empty}</p>}
        {list?.map((u) => (
          <UserRow key={u.id} user={u}>
            <button className="btn small" onClick={() => remove(u)}>{action}</button>
          </UserRow>
        ))}
      </div>
    </>
  );
}

/* ---------- Sessions ---------- */

function device(ua) {
  if (!ua) return "Unknown device";
  const os = /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "Device";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /python|curl/i.test(ua) ? "Script" : "Browser";
  return `${br} on ${os}`;
}

function SessionSection() {
  const { signOut } = useAuth();
  const [list, setList] = useState(null);
  const load = () => api("/me/sessions").then(setList);
  useEffect(() => { load(); }, []);
  const end = async (id) => { await api(`/me/sessions/${id}`, { method: "DELETE" }); load(); };
  const others = list?.filter((x) => !x.current).length || 0;
  return (
    <>
      <Head title="Where you're signed in">If you don't recognise a device, sign it out and change your password.</Head>
      <div className="card list-card">
        {!list && <RowsSkeleton count={3} avatar={40} />}
        {list?.map((x) => (
          <div key={x.id} className="setting-row">
            <div className="session-icon" aria-hidden="true">{/iPhone|Android/.test(x.user_agent) ? "▯" : "▭"}</div>
            <div className="grow">
              <div className="strong">{device(x.user_agent)} {x.current && <span className="pill ok">This device</span>}</div>
              <div className="muted small">{x.ip || "Unknown place"} · active {timeAgo(x.last_seen)} · signed in {timeAgo(x.created_at)}</div>
            </div>
            {!x.current && <button className="btn small" onClick={() => end(x.id)}>Sign out</button>}
          </div>
        ))}
      </div>
      <div className="row gap">
        <button className="btn" disabled={!others} onClick={async () => { await api("/me/sessions", { method: "DELETE" }); load(); }}>Sign out all other devices</button>
        <button className="btn danger" onClick={async () => (await ask("Log out on every device?", { body: "Including this one.", confirm: "Log out everywhere", danger: true })) && signOut(true)}>Log out everywhere</button>
      </div>
      <E2eeDevices />
    </>
  );
}

/* ---------- Your data ---------- */

function DataSection() {
  const { user, signOut } = useAuth();
  const [state, run] = useSaver();
  const [confirm, setConfirm] = useState("");
  const [pw, setPw] = useState("");
  const [asking, setAsking] = useState(false);
  const download = () => run(async () => {
    const data = await api("/me/export");
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `human-${user.username}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, "Downloaded");
  const del = async () => {
    if (await run(() => api("/me/delete", { method: "POST", body: { confirm, password: pw } }), "Deleted")) signOut(false);
  };
  return (
    <>
      <Head title="Your data">It's yours. Take it with you, or take it away.</Head>
      <div className="card setting-row">
        <div className="grow">
          <div className="strong">Download your data</div>
          <div className="muted small">Your profile, posts with their media links, comments, and who you follow, as one file.</div>
        </div>
        <button className="btn primary" disabled={state.busy} onClick={download}>Download</button>
      </div>
      <div className="card danger-zone stack">
        <div className="strong">Delete your account</div>
        <p className="muted small">This removes your profile, posts, comments, messages and stories for good. It can't be undone.</p>
        {!asking ? (
          <div><button className="btn danger" onClick={() => setAsking(true)}>Delete my account…</button></div>
        ) : (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); del(); }}>
            <label>Type <b>{user.username}</b> to confirm<input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus /></label>
            <PasswordField value={pw} onChange={setPw} label="Your password" />
            <div className="row gap">
              <button className="btn danger" disabled={state.busy || confirm.trim().replace(/^@/, "").toLowerCase() !== user.username}>Delete forever</button>
              <button type="button" className="btn" onClick={() => setAsking(false)}>Cancel</button>
            </div>
          </form>
        )}
      </div>
      <Status state={state} />
    </>
  );
}
