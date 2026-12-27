import { useEffect, useRef, useState } from "react";
import { DevLink, EmailStatus } from "./EmailPages";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../lib/api";
import { isTeam } from "../lib/moderation";
import { useAuth } from "../lib/auth";
import { timeAgo } from "../lib/format";
import { access, deviceWants, glide, setAccess } from "../lib/a11y";
import Avatar from "../components/Avatar";
import AvatarEditor from "../components/AvatarEditor";
import UserRow from "../components/UserRow";
import { getLimit, minutesToday, setLimit } from "../components/CalmTime";
import { ask } from "../components/Dialogs";
import { toast } from "../components/PostCard";
import { RowsSkeleton } from "../components/Skeleton";
import { UsernameField, usernameProblem } from "../components/SignupFields";
import Icon from "../components/Icon";
import { KINDS, deviceState, deviceSupported, setDevice } from "../lib/notifications";
import { BadgeSettings } from "../components/Badges";
import { InstallSteps } from "../components/Phone";
import { isApple, isInstalled } from "../lib/device";
import { pushing } from "../lib/webPush";
import { isNative, openNotificationSettings, pushState, saveFile, setPush } from "../lib/native";
import { askBattery, askFullScreen, phoneAllows, setStandby, standbyOn } from "../lib/phone";
import E2eeDevices from "../components/E2eeDevices";
import { SecondStepForm } from "../components/SecondStep";
import { collectData } from "../lib/exportData";

/** Logs out and goes Home, which visitors can see too. */
function useLogOut() {
  const { signOut } = useAuth();
  const navigate = useNavigate();
  return (everywhere = false) => signOut(everywhere, () => navigate("/"));
}

const GROUPS = [
  ["Your account", [["profile", "Edit profile", "tag"], ["account", "Sign-in details", "key"], ["badges", "Badges", "seal"]]],
  ["Privacy and safety", [["privacy", "Privacy", "lock"], ["people", "Blocked and muted", "shieldAlert"], ["sessions", "Where you're signed in", "devices"]]],
  ["Preferences", [["notifications", "Notifications", "bell"], ["access", "Accessibility", "access"], ["time", "Your time", "clock"]]],
  ["Your data", [["data", "Download or delete", "download"]]],
];
const SECTIONS = GROUPS.flatMap(([, items]) => items);
const TITLE = Object.fromEntries(SECTIONS.map(([k, label]) => [k, label]));

/**
 * Everything the search box can find: [section, row id, label, extra words].
 * Row ids match the `id`s of the rows below (prefixed with "set-"), so a result scrolls to it.
 */
const INDEX = [
  ["profile", "photo", "Profile photo", "avatar picture image"],
  ["profile", "name", "Name", "display name"],
  ["profile", "bio", "Bio", "about description"],
  ["profile", "pronouns", "Pronouns", "she he they"],
  ["profile", "website", "Website", "link url"],
  ["profile", "gender", "Gender", ""],
  ["account", "username", "Username", "handle rename"],
  ["account", "email", "Email address", "verify mail"],
  ["account", "phone", "Phone number", "mobile sms"],
  ["account", "password", "Password", "change reset security"],
  ["account", "second-step", "Second sign-in step", "two factor 2fa authenticator code recovery security"],
  ["account", "google", "Google sign-in", "linked account"],
  ["badges", "badges", "Badges", "verified creator brand human vouched beta checkmark"],
  ["privacy", "private", "Private account", "public followers approve"],
  ["privacy", "suggestions", "Suggest my account to others", "discover recommended find"],
  ["privacy", "dm", "Who can message you", "messages dm chat inbox"],
  ["privacy", "comments", "Who can comment on your posts", "replies"],
  ["privacy", "tags", "Who can tag and credit you", "tagging credits"],
  ["privacy", "mentions", "Who can @mention you", "mentions at"],
  ["privacy", "likes", "Hide like counts", "likes number"],
  ["privacy", "requests", "Follow requests", "approve pending"],
  ["people", "blocked", "Blocked accounts", "block unblock"],
  ["people", "muted", "Muted accounts", "mute unmute hide"],
  ["sessions", "sessions", "Devices you're signed in on", "log out sign out everywhere security"],
  ["sessions", "backup", "Message backup", "recovery code restore encrypted messages new phone"],
  ["sessions", "backup", "Add a device", "scan qr code approve link new phone browser old messages"],
  ["sessions", "keys", "Encryption keys", "encrypted messages devices"],
  ["notifications", "pause", "Pause all notifications", "quiet do not disturb snooze"],
  ["notifications", "device", "Notifications on this device", "push browser pop up alerts iphone home screen install app"],
  ["notifications", "email", "Email summary", "digest weekly daily newsletter"],
  ["notifications", "kinds", "Choose which notifications you get", "likes comments followers mentions tags reposts vouches credits"],
  ["access", "text", "Text size", "larger bigger font zoom read"],
  ["access", "contrast", "Stronger contrast", "colors darker lighter low vision see"],
  ["access", "still", "Less motion", "reduce animations moving dizzy"],
  ["access", "autoplay", "Videos and stories start by themselves", "autoplay play pause"],
  ["access", "subtitles", "Subtitles", "captions cc deaf hearing sound words"],
  ["access", "shortcuts", "Single-key shortcuts", "keyboard letters voice control"],
  ["time", "limit", "Daily time reminder", "screen time limit minutes"],
  ["data", "download", "Download your data", "export backup"],
  ["data", "delete", "Delete your account", "remove close deactivate"],
];

/** For admins and moderators, and for anyone who still has it on from when they were one. */
const hasSecondStep = (user) => isTeam(user) || user.second_step;

function searchSettings(q, user) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return INDEX.filter(([sec, row, label, extra]) => {
    if (row === "second-step" && !hasSecondStep(user)) return false;
    const hay = `${label} ${extra} ${TITLE[sec]}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export default function Settings() {
  const { user } = useAuth();
  const logOut = useLogOut();
  const [params, setParams] = useSearchParams();
  const chosen = SECTIONS.some(([k]) => k === params.get("s")) ? params.get("s") : null;
  const section = chosen || "profile";
  const focus = params.get("focus");
  const [q, setQ] = useState("");
  const results = searchSettings(q, user);
  const go = (k, row) => {
    setQ("");
    setParams(row ? { s: k, focus: row } : { s: k }, { replace: !!chosen });
  };

  // A search result scrolls to its row and lights it up for a moment.
  useEffect(() => {
    if (!focus) return;
    let tries = 0;
    const t = setInterval(() => {
      const el = document.getElementById(`set-${focus}`);
      if (el || ++tries > 20) clearInterval(t);
      if (!el) return;
      el.scrollIntoView({ behavior: glide(), block: "center" });
      el.classList.remove("setting-flash");
      void el.offsetWidth;
      el.classList.add("setting-flash");
      el.querySelector("input, select, textarea, button")?.focus({ preventScroll: true });
    }, 100);
    return () => clearInterval(t);
  }, [focus, section]);

  return (
    <div className="page settings-page">
      <h1 className="large-title settings-title">Settings</h1>
      <div className={chosen ? "settings-layout" : "settings-layout at-index"}>
        <nav className="settings-nav" aria-label="Settings sections">
          <div className="settings-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              placeholder="Search settings"
              aria-label="Search settings"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && results[0]) go(results[0][0], results[0][1]);
                if (e.key === "Escape") setQ("");
              }}
            />
          </div>
          {q.trim() ? (
            <div className="settings-results" role="group" aria-label="Matching settings">
              {results.length === 0 && <p className="muted small settings-noresult">Nothing matches “{q.trim()}”.</p>}
              {results.map(([k, row, label]) => (
                <button key={`${k}-${row}`} onClick={() => go(k, row)}>
                  <span className="strong">{label}</span>
                  <span className="muted small">{TITLE[k]}</span>
                </button>
              ))}
            </div>
          ) : (
            GROUPS.map(([group, items]) => (
              <div key={group} className="settings-group">
                <div className="settings-group-title">{group}</div>
                {items.map(([k, label, icon]) => (
                  <button key={k} className={section === k ? "on" : ""} aria-current={section === k ? "page" : undefined} onClick={() => go(k)}>
                    <Icon name={icon} size={18} />
                    <span className="grow">{label}</span>
                    <Icon name="forward" size={16} className="settings-chevron" />
                  </button>
                ))}
              </div>
            ))
          )}
          <Link className="settings-admin settings-help" to="/help">Help and support →</Link>
          <Link className="settings-admin" to="/support/decisions">Account status →</Link>
          {isTeam(user) && <Link className="settings-admin" to="/admin">Admin dashboard →</Link>}
          <p className="small muted settings-legal"><Link to="/privacy">Privacy policy</Link> · <Link to="/terms">Terms of use</Link></p>
          <div className="settings-nav-foot">
            <button className="link danger-text" onClick={() => logOut()}>Log out</button>
          </div>
        </nav>
        <section className="settings-panel" key={section}>
          <button className="settings-back" onClick={() => setParams({}, { replace: false })}>
            <Icon name="back" size={18} /> Settings
          </button>
          {section === "profile" && <ProfileSection />}
          {section === "account" && <AccountSection />}
          {section === "badges" && <div id="set-badges"><BadgeSettings /></div>}
          {section === "privacy" && <PrivacySection go={go} />}
          {section === "notifications" && <NotificationSection go={go} />}
          {section === "access" && <AccessSettings />}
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
      {/* Always there, so a screen reader notices when words appear in it. */}
      <span role="status">{state.msg && <span className="saved-tick"><span aria-hidden="true">✓ </span>{state.msg}</span>}</span>
      {state.error && <p role="alert" className="error">{state.error}</p>}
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

function Toggle({ id, title, hint, checked, onChange, disabled }) {
  return (
    <div className="setting-row" id={id && `set-${id}`}>
      <div className="grow">
        <div className="strong">{title}</div>
        {hint && <div className="muted small" id={id && `hint-${id}`}>{hint}</div>}
      </div>
      <label className="switch">
        <input type="checkbox" aria-label={title} aria-describedby={id && hint ? `hint-${id}` : undefined} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span />
      </label>
    </div>
  );
}

function Choice({ id, title, hint, value, options, onChange, disabled }) {
  return (
    <div className="setting-row column" id={id && `set-${id}`}>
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
      <div className="card setting-photo" id="set-photo">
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
        <label id="set-name">Name<input value={f.display_name} maxLength={50} onChange={set("display_name")} /></label>
        <div className="two-col">
          <label id="set-pronouns">Pronouns<input value={f.pronouns} maxLength={30} placeholder="e.g. she/her" onChange={set("pronouns")} /></label>
          <label id="set-website">Website<input value={f.website} maxLength={100} placeholder="yoursite.com" onChange={set("website")} /></label>
        </div>
        <label id="set-gender">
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
        <label id="set-bio">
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
    ...(hasSecondStep(user) ? [["second-step", "Second step", user.second_step ? "On: a code from your phone" : "Off"]] : []),
  ];
  return (
    <>
      <Head title="Sign-in details">Change how you sign in. We'll ask for your password before changing anything important.</Head>
      <div className="card list-card">
        {rows.map(([k, label, value]) => (
          <div key={k} id={`set-${k}`} className={`cred-row ${open === k ? "open" : ""}`}>
            <button className="cred-summary" aria-expanded={open === k} onClick={() => setOpen(open === k ? null : k)}>
              <span className="cred-label">{label}</span>
              <span className="cred-value">{value}</span>
              <span className="cred-edit">{open === k ? "Close" : "Change"}</span>
            </button>
            {k === "email" && user.email && <div className="cred-status"><EmailStatus /></div>}
            {open === k && (
              <div className="cred-body">
                {k === "username" && <UsernameForm done={() => setOpen(null)} />}
                {k === "email" && <EmailForm done={() => setOpen(null)} />}
                {k === "phone" && <PhoneForm done={() => setOpen(null)} />}
                {k === "password" && <PasswordForm done={() => setOpen(null)} />}
                {k === "second-step" && <SecondStepForm done={() => setOpen(null)} />}
              </div>
            )}
          </div>
        ))}
        <div className="cred-row" id="set-google">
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
      <UsernameField value={name} onChange={setName} current={user.username} autoFocus placeholder="New username" />
      <p className="muted small">Your old links will stop working. Letters, numbers, dots and underscores only.</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy || name === user.username || !!usernameProblem(name)}>Change username</button><Status state={state} /></div>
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
      {mismatch && <p role="alert" className="error">The passwords don't match</p>}
      <p className="muted small">At least 8 characters. Changing it signs you out everywhere else.</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy || mismatch}>{user.has_password ? "Change password" : "Set password"}</button><Status state={state} /></div>
    </form>
  );
}

/* ---------- Privacy ---------- */

function PrivacySection({ go }) {
  const { user } = useAuth();
  const [state, run] = useSaver();
  const save = (patch) => run(() => api("/me", { method: "PATCH", body: patch }));
  return (
    <>
      <Head title="Privacy">Decide who can see you and who can reach you. Changes save as soon as you make them.</Head>

      <h3 className="settings-sub">Who can see you</h3>
      <div className="card list-card">
        <Toggle
          id="private"
          title="Private account"
          hint="Only people you approve see your posts, followers and following. Switching to public approves everyone waiting."
          checked={user.is_private}
          disabled={state.busy}
          onChange={(v) => save({ is_private: v })}
        />
        <Toggle
          id="suggestions"
          title="Suggest my account to others"
          hint="Lets Human show you in “People to follow”. People can still find you by searching."
          checked={user.show_in_suggestions ?? true}
          disabled={state.busy}
          onChange={(v) => save({ show_in_suggestions: v })}
        />
        <Toggle
          id="likes"
          title="Hide like counts"
          hint="Others won't see how many likes your posts get. You still will."
          checked={user.hide_like_counts}
          disabled={state.busy}
          onChange={(v) => save({ hide_like_counts: v })}
        />
      </div>

      <h3 className="settings-sub">Who can reach you</h3>
      <div className="card list-card">
        <Choice
          id="dm"
          title="Who can message you"
          hint="People you already chat with can always reply."
          value={user.dm_policy}
          disabled={state.busy}
          options={[["everyone", "Everyone"], ["following", "People I follow"], ["none", "No one new"]]}
          onChange={(v) => save({ dm_policy: v })}
        />
        <Choice
          id="comments"
          title="Who can comment on your posts"
          value={user.comment_policy}
          disabled={state.busy}
          options={[["everyone", "Everyone"], ["followers", "My followers"]]}
          onChange={(v) => save({ comment_policy: v })}
        />
        <Choice
          id="tags"
          title="Who can tag and credit you"
          value={user.tag_policy}
          disabled={state.busy}
          options={[["everyone", "Everyone"], ["following", "People I follow"], ["none", "No one"]]}
          onChange={(v) => save({ tag_policy: v })}
        />
        <Choice
          id="mentions"
          title="Who can @mention you"
          hint="Anyone can still type your name. This decides whose mentions notify you."
          value={user.mention_policy || "everyone"}
          disabled={state.busy}
          options={[["everyone", "Everyone"], ["following", "People I follow"], ["none", "No one"]]}
          onChange={(v) => save({ mention_policy: v })}
        />
      </div>
      <Status state={state} />

      <h3 className="settings-sub">Safety</h3>
      <div className="card list-card">
        <button className="setting-row setting-link" onClick={() => go("people")}>
          <Icon name="shieldAlert" size={20} />
          <span className="grow"><span className="strong">Blocked and muted</span><span className="muted small block">See and undo who you've blocked or muted.</span></span>
          <Icon name="forward" size={16} />
        </button>
        <button className="setting-row setting-link" onClick={() => go("sessions")}>
          <Icon name="devices" size={20} />
          <span className="grow"><span className="strong">Where you're signed in</span><span className="muted small block">Sign out a phone or computer you don't recognise.</span></span>
          <Icon name="forward" size={16} />
        </button>
      </div>
      {user.is_private && <FollowRequests />}
    </>
  );
}

function FollowRequests() {
  const [list, setList] = useState(null);
  const load = () => api("/me/follow-requests").then(setList).catch(() => setList((l) => l || []));
  useEffect(() => { load(); }, []);
  const act = async (u, action) => {
    await api(`/me/follow-requests/${u.username}/${action}`, { method: "POST" }).catch((e) => toast(e.message));
    load();
  };
  return (
    <>
      <h3 className="settings-sub">Follow requests</h3>
      <div className="card" id="set-requests">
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

const PAUSES = [[0, "Off"], [60, "1 hour"], [480, "8 hours"], [1440, "1 day"], [10080, "1 week"]];

/** A small on/off button for one cell of the notification table. */
function Cell({ on, label, disabled, onChange }) {
  return (
    <button
      type="button"
      className={on ? "ncell on" : "ncell"}
      aria-pressed={on}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
    >
      {on ? <Icon name="check" size={15} stroke={2.6} /> : null}
    </button>
  );
}

/** Notifications from this browser, or from the iPhone app on the Home Screen. */
function BrowserPopups() {
  const [device, setDeviceState] = useState(deviceState);
  const [steps, setSteps] = useState(false);
  const install = isApple && !isInstalled;
  return (
    <div className="setting-row" id="set-device">
      <Icon name="devices" size={22} />
      <div className="grow">
        <div className="strong">Notifications on this device</div>
        <div className="muted small">
          {device === "unsupported"
            ? install
              ? "On an iPhone or iPad, notifications work once Human is on your Home Screen."
              : "This browser can't show notifications."
            : device === "blocked"
              ? isApple
                ? "Notifications are off for Human. Allow them in your device's Settings, under Notifications, then come back."
                : "Your browser is blocking notifications from Human. Allow them in the browser's site settings, then come back."
              : device === "on" && !pushing()
                ? "Shows a notification while Human is open but out of sight. Pick which kinds below, under Device."
                : "Get messages, calls and activity here, even when Human is closed. Pick which kinds below, under Device."}
        </div>
      </div>
      {install && device === "unsupported" && <button className="btn small" onClick={() => setSteps(true)}>Show me how</button>}
      {steps && <InstallSteps onClose={() => setSteps(false)} />}
      {deviceSupported() && device !== "blocked" && (
        <label className="switch">
          <input type="checkbox" aria-label="Notifications on this device" checked={device === "on"} onChange={async (e) => setDeviceState(await setDevice(e.target.checked))} />
          <span />
        </label>
      )}
    </div>
  );
}

const PHONE_TEXT = {
  checking: "Checking…",
  unavailable: "Not available yet: this Human server hasn't set up phone notifications.",
  blocked: "Android is blocking notifications from Human. Allow them in your phone's settings.",
  on: "This phone gets messages, calls and activity, even when Human is closed. Pick which kinds below, under Device.",
};
PHONE_TEXT.off = PHONE_TEXT.ask = "Get messages, calls and activity on this phone, even when Human is closed.";

/**
 * Calls and messages in the background. Without Firebase on the server, the app can keep its own
 * connection open instead. Shows nothing in an installed app that's too old for it.
 */
function PhoneBackground({ push }) {
  const [on, setOn] = useState(standbyOn);
  const [allows, setAllows] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const check = () => !document.hidden && phoneAllows().then(setAllows);
    check();
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
  if (!allows || push === "checking") return null;

  const flip = async (next) => {
    setError("");
    try {
      await setStandby(next);
      setOn(next);
      if (next && !allows.battery) await askBattery();
      setAllows(await phoneAllows());
    } catch (e) {
      setError(e.message);
    }
  };
  return (
    <>
      {(push === "unavailable" || on) && (
        <div className="setting-row" id="set-standby">
          <Icon name="phone" size={22} />
          <div className="grow">
            <div className="strong">Stay connected in the background</div>
            <div className="muted small">
              Calls ring and messages arrive while Human is in the background. Uses some battery and shows a small notification. Swiping Human away from your recent apps stops it.
            </div>
            {on && !allows.battery && (
              <p className="small">Your phone may still cut the connection while it sleeps. <button className="text-btn" onClick={askBattery}>Allow it to stay on</button></p>
            )}
            {error && <p role="alert" className="error">{error}</p>}
          </div>
          <label className="switch">
            <input type="checkbox" aria-label="Stay connected in the background" checked={on} onChange={(e) => flip(e.target.checked)} />
            <span />
          </label>
        </div>
      )}
      {(on || push === "on") && !allows.fullScreen && (
        <div className="setting-row">
          <Icon name="phone" size={22} />
          <div className="grow">
            <div className="strong">Calls on the lock screen</div>
            <div className="muted small">Android only shows calls as a small notification for now. Allow full-screen notifications to see who's calling.</div>
          </div>
          <button className="btn small" onClick={askFullScreen}>Open settings</button>
        </div>
      )}
    </>
  );
}

/** The same row inside the Android app, where notifications are real pushes. */
function PhoneNotifications() {
  const [state, setState] = useState("checking");
  const [error, setError] = useState("");

  useEffect(() => {
    const check = () => !document.hidden && pushState().then(setState);
    check();
    // Coming back from Android's settings.
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);

  const flip = async (on) => {
    setError("");
    try {
      setState(await setPush(on));
    } catch (e) {
      setError(e.message);
    }
  };

  return (
    <>
    <div className="setting-row" id="set-device">
      <Icon name="devices" size={22} />
      <div className="grow">
        <div className="strong">Notifications on this phone</div>
        <div className="muted small">{PHONE_TEXT[state]}</div>
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      {state === "blocked" && <button className="btn small" onClick={openNotificationSettings}>Open settings</button>}
      {["on", "off", "ask"].includes(state) && (
        <label className="switch">
          <input type="checkbox" aria-label="Notifications on this phone" checked={state === "on"} onChange={(e) => flip(e.target.checked)} />
          <span />
        </label>
      )}
    </div>
    <PhoneBackground push={state} />
    </>
  );
}

function NotificationSection({ go }) {
  const { user } = useAuth();
  const [state, run] = useSaver();
  const save = (patch, done) => run(() => api("/me", { method: "PATCH", body: patch }), done);
  const lists = {
    app: new Set(user.notify_off || []),
    push: new Set(user.notify_push_off || []),
    email: new Set(user.notify_email_off || []),
  };
  const field = { app: "notify_off", push: "notify_push_off", email: "notify_email_off" };
  const flip = (where, kinds, on) => {
    const next = new Set(lists[where]);
    kinds.forEach((k) => (on ? next.delete(k) : next.add(k)));
    save({ [field[where]]: [...next] });
  };
  const paused = user.notify_paused_until && new Date(user.notify_paused_until) > new Date();
  const digest = user.email_digest || "off";

  return (
    <>
      <Head title="Notifications">Pick what's worth interrupting you for, and where. Changes save as soon as you make them.</Head>

      <div className="card list-card">
        <div className="setting-row column" id="set-pause">
          <div>
            <div className="strong">Pause all</div>
            <div className="muted small">
              {paused
                ? `Paused until ${new Date(user.notify_paused_until).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}. Nothing pops up or gets emailed; your list still fills up.`
                : "Take a break. Nothing pops up or gets emailed until the time's up; your list still fills up."}
            </div>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Pause all">
            {PAUSES.map(([m, label]) => {
              const on = m === 0 ? !paused : false;
              return (
                <button key={m} role="radio" aria-checked={on} className={on ? "on" : ""} disabled={state.busy} onClick={() => save({ pause_minutes: m }, m ? `Paused for ${label}` : "Notifications back on")}>
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {isNative ? <PhoneNotifications /> : <BrowserPopups />}

        <div className="setting-row column" id="set-email">
          <div>
            <div className="strong">Email summary</div>
            <div className="muted small">
              {user.email && user.email_verified
                ? `A short round-up of what you haven't seen, including new posts from people you follow, sent to ${user.email}. Only sent when there's something new.`
                : user.email
                  ? "Confirm your email address first, then we can send you a summary."
                  : "Add an email address first, then we can send you a summary."}
              {(!user.email || !user.email_verified) && (
                <> <button className="text-btn" onClick={() => go("account", "email")}>Go to sign-in details</button></>
              )}
            </div>
          </div>
          <div className="segmented" role="radiogroup" aria-label="Email summary">
            {[["off", "Off"], ["daily", "Daily"], ["weekly", "Weekly"]].map(([v, label]) => (
              <button key={v} role="radio" aria-checked={digest === v} className={digest === v ? "on" : ""} disabled={state.busy} onClick={() => save({ email_digest: v })}>
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <h3 className="settings-sub" id="set-kinds">What you hear about</h3>
      <p className="muted small settings-note">
        <b>In app</b> puts it in your notifications list; turning it off stops that kind everywhere. <b>Device</b> pops up on this device. <b>Email</b> includes it in your summary. To hear about someone's new posts, tap the bell on their profile.
      </p>
      {KINDS.map(([group, kinds]) => {
        const keys = kinds.map(([k]) => k);
        const allOn = keys.every((k) => !lists.app.has(k));
        return (
          <div key={group} className="card ntable" role="table" aria-label={group}>
            <div className="ntable-row ntable-head" role="row">
              <span className="grow strong" role="columnheader">{group}</span>
              <span role="columnheader">In app</span>
              <span role="columnheader">Device</span>
              <span role="columnheader">Email</span>
            </div>
            {kinds.map(([k, label]) => {
              const inApp = !lists.app.has(k);
              return (
                <div key={k} className={inApp ? "ntable-row" : "ntable-row is-off"} role="row">
                  <span className="grow" role="cell">{label}</span>
                  <span role="cell"><Cell on={inApp} label={`${label}: in app`} disabled={state.busy} onChange={(v) => flip("app", [k], v)} /></span>
                  <span role="cell"><Cell on={inApp && !lists.push.has(k)} label={`${label}: device`} disabled={state.busy || !inApp} onChange={(v) => flip("push", [k], v)} /></span>
                  <span role="cell"><Cell on={inApp && !lists.email.has(k)} label={`${label}: email`} disabled={state.busy || !inApp} onChange={(v) => flip("email", [k], v)} /></span>
                </div>
              );
            })}
            <div className="ntable-foot" role="row">
              <span role="cell">
              <button className="text-btn small" disabled={state.busy} onClick={() => flip("app", keys, !allOn)}>
                {allOn ? `Turn off all ${group.toLowerCase()}` : `Turn on all ${group.toLowerCase()}`}
              </button>
              </span>
            </div>
          </div>
        );
      })}
      <Status state={state} />
    </>
  );
}

/* ---------- Accessibility ---------- */

const TEXT_SIZES = [["normal", "Normal"], ["large", "Large"], ["larger", "Larger"], ["largest", "Largest"]];

function AccessSettings() {
  const [now, setNow] = useState(access);
  const device = deviceWants();
  const set = (patch) => {
    setAccess(patch);
    setNow(access());
  };
  return (
    <>
      <Head title="Accessibility">Make Human easier to see, hear and use. These stay on this device and change right away.</Head>
      <div className="card list-card">
        <Choice id="text" title="Text size" hint="Comes on top of the text size of your browser." value={now.text} options={TEXT_SIZES} onChange={(text) => set({ text })} />
        <Toggle
          id="contrast"
          title="Stronger contrast"
          hint={device.contrast ? "On, because this device asks for more contrast." : "Darker grey text and clearer edges around buttons and boxes."}
          checked={now.contrast || device.contrast}
          disabled={device.contrast}
          onChange={(contrast) => set({ contrast })}
        />
        <Toggle
          id="still"
          title="Less motion"
          hint={device.still ? "On, because this device asks for less motion." : "No sliding or fading, and videos and stories wait until you press Play."}
          checked={now.still || device.still}
          disabled={device.still}
          onChange={(still) => set({ still })}
        />
        <Toggle
          id="autoplay"
          title="Videos and stories start by themselves"
          hint={now.still || device.still ? "Off while Less motion is on." : "Turn this off to start each one yourself."}
          checked={now.autoplay && !now.still && !device.still}
          disabled={now.still || device.still}
          onChange={(autoplay) => set({ autoplay })}
        />
        <Toggle id="subtitles" title="Subtitles" hint="Shown on every video that has them." checked={now.subtitles} onChange={(subtitles) => set({ subtitles })} />
        <Toggle
          id="shortcuts"
          title="Single-key shortcuts"
          hint="Letters like L to like a short and M to mute. Turn them off if you use voice control or press keys by accident."
          checked={now.shortcuts}
          onChange={(shortcuts) => set({ shortcuts })}
        />
      </div>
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
      <div className="card stack" id="set-limit">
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
        id="blocked"
        title="Blocked"
        path="/me/blocked"
        empty="You haven't blocked anyone."
        hint="Blocked people can't find your profile, see your posts or message you."
        action="Unblock"
        undo={(u) => api(`/users/${u.username}/block`, { method: "DELETE" })}
      />
      <PeopleList
        id="muted"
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

function PeopleList({ id, title, path, empty, hint, action, undo }) {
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
      <div className="card" id={`set-${id}`}>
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
  const logOut = useLogOut();
  const [list, setList] = useState(null);
  const load = () => api("/me/sessions").then(setList);
  useEffect(() => { load(); }, []);
  const end = async (id) => { await api(`/me/sessions/${id}`, { method: "DELETE" }); load(); };
  const others = list?.filter((x) => !x.current).length || 0;
  return (
    <>
      <Head title="Where you're signed in">If you don't recognise a device, sign it out and change your password.</Head>
      <div className="card list-card" id="set-sessions">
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
        <button className="btn danger" onClick={async () => (await ask("Log out on every device?", { body: "Including this one.", confirm: "Log out everywhere", danger: true })) && logOut(true)}>Log out everywhere</button>
      </div>
      <E2eeDevices />
    </>
  );
}

/* ---------- Your data ---------- */

function DataSection() {
  const { user } = useAuth();
  const logOut = useLogOut();
  const [state, run] = useSaver();
  const [confirm, setConfirm] = useState("");
  const [pw, setPw] = useState("");
  const [asking, setAsking] = useState(false);
  const [progress, setProgress] = useState("");
  const download = () => run(async () => {
    const data = await collectData(user, (done, total) => setProgress(`Reading chat ${done + 1} of ${total}…`)).finally(() => setProgress(""));
    const file = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    await saveFile(file, `human-${user.username}-${new Date().toISOString().slice(0, 10)}.json`);
  }, isNative ? "Saved to your phone" : "Downloaded");
  const del = async () => {
    if (await run(() => api("/me/delete", { method: "POST", body: { confirm, password: pw } }), "Deleted")) logOut();
  };
  return (
    <>
      <Head title="Your data">It's yours. Take it with you, or take it away.</Head>
      {progress && <p className="muted small" role="status">{progress}</p>}
      <div className="card setting-row" id="set-download">
        <div className="grow">
          <div className="strong">Download your data</div>
          <div className="muted small">Your profile, posts, stories, comments, messages and who you follow, as one file. Encrypted messages are opened on this device, so keep the file somewhere safe. Links to photos and videos in it work for 7 days.</div>
        </div>
        <button className="btn primary" disabled={state.busy} onClick={download}>{progress ? "Preparing…" : "Download"}</button>
      </div>
      <div className="card danger-zone stack" id="set-delete">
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
