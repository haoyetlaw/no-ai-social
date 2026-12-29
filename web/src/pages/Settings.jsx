import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { composing, isEnter } from "../lib/keys";
import { DevLink, EmailStatus } from "./EmailPages";
import { Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import { api, hasSession } from "../lib/api";
import { forgetLists, onForget } from "../lib/cache";
import { useTitle } from "../lib/nav";
import { isTeam } from "../lib/moderation";
import { useAuth } from "../lib/auth";
import { timeAgo } from "../lib/format";
import { onAnyCall } from "../lib/callMedia";
import { access, deviceWants, glide, setAccess } from "../lib/a11y";
import Avatar from "../components/Avatar";
import AvatarEditor from "../components/AvatarEditor";
import LoadError from "../components/LoadError";
import UserRow from "../components/UserRow";
import { getLimit, minutesToday, setLimit } from "../components/CalmTime";
import { ask } from "../components/Dialogs";
import { toast } from "../components/PostCard";
import { RowsSkeleton } from "../components/Skeleton";
import { UsernameField, usernameProblem } from "../components/SignupFields";
import { SAFETY_HELP } from "../components/Safety";
import CloseFriends from "../components/CloseFriends";
import Icon from "../components/Icon";
import { KINDS, deviceState, deviceSupported, deviceZone, setDevice } from "../lib/notifications";
import { BadgeSettings } from "../components/Badges";
import { InstallSteps } from "../components/Phone";
import { isApple, isInstalled } from "../lib/device";
import { pushing } from "../lib/webPush";
import { isNative, openNotificationSettings, pushState, saveFile, setPush } from "../lib/native";
import { askBattery, askFullScreen, phoneAllows, setStandby, standbyOn } from "../lib/phone";
import E2eeDevices from "../components/E2eeDevices";
import { SecondStepForm } from "../components/SecondStep";
import { collectData } from "../lib/exportData";
import { chosenLanguage, deviceLanguage, locale, rememberLanguage, showLanguage, tr, trn } from "../lib/tr";
import { LANGUAGES } from "../lang/languages";
import { dataUse, setDataUse, useUsesLess } from "../lib/data";

/** Logs out and goes Home, which visitors can see too. */
function useLogOut() {
  const { signOut } = useAuth();
  const navigate = useNavigate();
  return (everywhere = false) => signOut(everywhere, () => navigate("/"));
}

/** [section, name, icon, what's in it] */
const GROUPS = [
  [tr("Your account"), [
    ["profile", tr("Edit profile"), "tag", tr("Photo, name, bio and website")],
    ["account", tr("Sign-in details"), "key", tr("Username, email, phone and password")],
    ["badges", tr("Badges"), "seal", tr("What shows beside your name")],
  ]],
  [tr("Privacy and safety"), [
    ["privacy", tr("Privacy"), "lock", tr("Who can see, message, call and tag you")],
    ["people", tr("Blocked and muted"), "shieldAlert", tr("See the list and undo")],
    ["sessions", tr("Where you're signed in"), "devices", tr("Devices, message backup and keys")],
  ]],
  [tr("Preferences"), [
    ["notifications", tr("Notifications"), "bell", tr("What pops up, quiet hours and emails")],
    ["access", tr("Accessibility"), "access", tr("Text size, contrast, motion and subtitles")],
    ["language", tr("Language"), "globe", tr("For the app and our emails")],
    ["usage", tr("Data use"), "signal", tr("Smaller photos and videos")],
    ["time", tr("Your time"), "clock", tr("A daily reminder to take a break")],
  ]],
  [tr("Your data"), [["data", tr("Download or delete"), "download", tr("A copy of everything, or closing your account")]]],
];
/** Pages of their own that people look for here: [address, name, icon, extra words for the search] */
const PAGES = [
  ["/help", tr("Help and support"), "help", tr("contact question problem support bug")],
  ["/support/decisions", tr("Account status"), "shield", tr("warning strike suspended appeal removed")],
];
const SECTIONS = GROUPS.flatMap(([, items]) => items);
const TITLE = Object.fromEntries(SECTIONS.map(([k, label]) => [k, label]));

/**
 * Everything the search box can find: [section, row id, label, extra words].
 * Row ids match the `id`s of the rows below (prefixed with "set-"), so a result scrolls to it.
 */
const INDEX = [
  ["profile", "photo", tr("Profile photo"), tr("avatar picture image")],
  ["profile", "name", tr("Name"), tr("display name")],
  ["profile", "bio", tr("Bio"), tr("about description")],
  ["profile", "pronouns", tr("Pronouns"), tr("she he they")],
  ["profile", "website", tr("Website"), tr("link url")],
  ["profile", "gender", tr("Gender"), ""],
  ["account", "username", tr("Username"), tr("handle rename")],
  ["account", "email", tr("Email address"), tr("verify mail")],
  ["account", "phone", tr("Phone number"), tr("mobile sms")],
  ["account", "password", tr("Password"), tr("change reset security")],
  ["account", "second-step", tr("Second sign-in step"), tr("two factor 2fa authenticator code recovery security")],
  ["account", "google", tr("Google sign-in"), tr("linked account")],
  ["badges", "badges", tr("Badges"), tr("verified creator brand human vouched beta checkmark")],
  ["privacy", "private", tr("Private account"), tr("public followers approve")],
  ["privacy", "suggestions", tr("Suggest my account to others"), tr("discover recommended find")],
  ["privacy", "dm", tr("Who can message you"), tr("messages dm chat inbox")],
  ["privacy", "calls", tr("Who can call you"), tr("calls phone video ring")],
  ["privacy", "comments", tr("Who can comment on your posts"), tr("replies")],
  ["privacy", "all-comments", tr("See all comments"), tr("answer hide delete replies")],
  ["privacy", "words", tr("Hidden words"), tr("comments filter spam insults mute block")],
  ["privacy", "tags", tr("Who can tag and credit you"), tr("tagging credits")],
  ["privacy", "mentions", tr("Who can @mention you"), tr("mentions at")],
  ["privacy", "close", tr("Close friends"), tr("stories list who can see")],
  ["privacy", "likes", tr("Hide like counts"), tr("likes number")],
  ["privacy", "requests", tr("Follow requests"), tr("approve pending")],
  ["people", "blocked", tr("Blocked accounts"), tr("block unblock")],
  ["people", "muted", tr("Muted accounts"), tr("mute unmute hide")],
  ["sessions", "sessions", tr("Devices you're signed in on"), tr("log out sign out everywhere security")],
  ["sessions", "backup", tr("Message backup"), tr("recovery code restore encrypted messages new phone")],
  ["sessions", "backup", tr("Add a device"), tr("scan qr code approve link new phone browser old messages")],
  ["sessions", "keys", tr("Encryption keys"), tr("encrypted messages devices")],
  ["notifications", "pause", tr("Pause all notifications"), tr("quiet do not disturb snooze")],
  ["notifications", "quiet", tr("Quiet hours"), tr("night sleep schedule do not disturb silent")],
  ["notifications", "from", tr("Whose activity pops up"), tr("strangers people i follow everyone fewer")],
  ["notifications", "device", tr("Notifications on this device"), tr("push browser pop up alerts iphone home screen install app")],
  ["notifications", "standby", tr("Stay connected in the background"), tr("battery calls ring")],
  ["notifications", "email", tr("Email summary"), tr("digest weekly daily newsletter")],
  ["notifications", "kinds", tr("Choose which notifications you get"), tr("likes comments followers mentions tags reposts vouches credits")],
  ["access", "text", tr("Text size"), tr("larger bigger font zoom read")],
  ["access", "contrast", tr("Stronger contrast"), tr("colors darker lighter low vision see")],
  ["access", "still", tr("Less motion"), tr("reduce animations moving dizzy")],
  ["access", "autoplay", tr("Videos and stories start by themselves"), tr("autoplay play pause")],
  ["access", "subtitles", tr("Subtitles"), tr("captions cc deaf hearing sound words")],
  ["access", "shortcuts", tr("Single-key shortcuts"), tr("keyboard letters voice control")],
  // Also in English, for someone who can't read the language it's in now.
  ["usage", "usage", tr("Data use"), tr("mobile slow connection save internet wifi quality")],
  ["language", "language", tr("Language"), `language ${LANGUAGES.map((l) => l.name).join(" ")}`],
  ["time", "limit", tr("Daily time reminder"), tr("screen time limit minutes")],
  ["data", "download", tr("Download your data"), tr("export backup")],
  ["data", "delete", tr("Delete your account"), tr("remove close deactivate")],
];

/** For admins and moderators, and for anyone who still has it on from when they were one. */
const hasSecondStep = (user) => isTeam(user) || user.second_step;

/** Rows that only some people have. */
const ONLY_IF = { "second-step": hasSecondStep, requests: (user) => user.is_private, standby: () => isNative };

function searchSettings(q, user) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const all = [
    ...INDEX.filter(([, row]) => !ONLY_IF[row] || ONLY_IF[row](user)).map(([section, row, label, extra]) => ({ section, row, label, extra: `${extra} ${TITLE[section]}`, where: TITLE[section] })),
    ...PAGES.map(([to, label, , extra]) => ({ to, label, extra, where: tr("Help") })),
    { logOut: true, label: tr("Log out"), extra: tr("sign out leave switch account"), where: tr("Settings") },
  ];
  const has = (text) => words.every((w) => text.toLowerCase().includes(w));
  // What's called that comes before what's only about it.
  return all.filter((x) => has(`${x.label} ${x.extra}`)).sort((a, b) => has(b.label) - has(a.label));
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
  const navigate = useNavigate();
  const location = useLocation();
  const type = useNavigationType();
  // How many steps back the list of sections is, if that's where this one was opened from.
  const up = location.state?.up;
  const go = (k, row) => {
    setQ("");
    setParams(row ? { s: k, focus: row } : { s: k }, chosen ? { replace: true, state: location.state } : { state: { up: 1 } });
  };
  /** From inside one section to another, so that Back returns to it. */
  const goOn = (k, row) => setParams(row ? { s: k, focus: row } : { s: k }, { state: up ? { up: up + 1 } : null });
  const goUp = () => (up ? navigate(-up) : setParams({}, { replace: true }));
  const open = (r) => (r.logOut ? logOut() : r.to ? navigate(r.to) : go(r.section, r.row));

  useTitle(chosen ? `${TITLE[chosen]} · ${tr("Settings")}` : tr("Settings"));

  // A section opens at its top, and the list is found where it was. On a phone each takes the
  // place of the other, so the keyboard and screen readers have to come along.
  const nav = useRef(null);
  const panel = useRef(null);
  const last = useRef(chosen);
  const listAt = useRef(0);
  useEffect(() => {
    if (chosen) return;
    const note = () => (listAt.current = window.scrollY);
    window.addEventListener("scroll", note, { passive: true });
    return () => window.removeEventListener("scroll", note);
  }, [chosen]);
  useLayoutEffect(() => {
    if (last.current === chosen) return;
    const left = last.current;
    last.current = chosen;
    if (!chosen) window.scrollTo(0, listAt.current);
    else if (type !== "POP" && !focus) window.scrollTo(0, 0);
    const at = document.activeElement;
    if (at && at !== document.body && at.getClientRects().length) return;
    (chosen ? panel.current : nav.current?.querySelector(`[data-section="${left}"]`))?.focus({ preventScroll: true });
  }, [chosen, type, focus]);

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
  }, [focus, section, location.key]);

  return (
    <div className="page settings-page">
      <h1 className="large-title settings-title">{tr("Settings")}</h1>
      <div className={chosen ? "settings-layout" : "settings-layout at-index"}>
        <nav className="settings-nav" ref={nav} aria-label={tr("Settings sections")}>
          <div className="settings-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              placeholder={tr("Search settings")}
              aria-label={tr("Search settings")}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (isEnter(e) && results[0] && !results[0].logOut) open(results[0]);
                if (e.key === "Escape" && !composing(e)) setQ("");
              }}
            />
          </div>
          {q.trim() ? (
            <div className="settings-results" role="group" aria-label={tr("Matching settings")}>
              {results.length === 0 && <p className="muted small settings-noresult">{tr("Nothing matches “{q}”.", { q: q.trim() })}</p>}
              {results.map((r) => {
                const words = <><span className="strong">{r.label}</span><span className="muted small">{r.where}</span></>;
                return r.to ? <Link key={r.to} to={r.to}>{words}</Link> : <button key={r.label} aria-label={r.logOut ? r.label : undefined} onClick={() => open(r)}>{words}</button>;
              })}
            </div>
          ) : (
            GROUPS.map(([group, items]) => (
              <div key={group} className="settings-group">
                <div className="settings-group-title">{group}</div>
                {items.map(([k, label, icon, about]) => (
                  <button key={k} data-section={k} aria-label={label} aria-describedby={`about-${k}`} className={section === k ? "on" : ""} aria-current={section === k ? "page" : undefined} onClick={() => go(k)}>
                    <Icon name={icon} size={18} />
                    <span className="grow">{label}<span className="settings-about" id={`about-${k}`}>{about}</span></span>
                    <Icon name="forward" size={16} className="settings-chevron" />
                  </button>
                ))}
              </div>
            ))
          )}
          {!q.trim() && (
            <div className="settings-group">
              <div className="settings-group-title">{tr("Help")}</div>
              {[...PAGES, isTeam(user) && ["/admin", tr("Admin dashboard"), "admin"]].filter(Boolean).map(([to, label, icon]) => (
                <Link key={to} to={to}>
                  <Icon name={icon} size={18} />
                  <span className="grow">{label}</span>
                  <Icon name="forward" size={16} className="settings-chevron" />
                </Link>
              ))}
              <button className="log-out" onClick={() => logOut()}>
                <Icon name="logout" size={18} />
                <span className="grow">{tr("Log out")}</span>
              </button>
            </div>
          )}
          <p className="small muted settings-legal"><Link to="/privacy">{tr("Privacy policy")}</Link><Link to="/terms">{tr("Terms of use")}</Link></p>
        </nav>
        <section className="settings-panel" key={section} ref={panel} tabIndex={-1} aria-label={TITLE[section]}>
          <button className="settings-back" onClick={goUp}>
            <Icon name="back" size={18} /> {tr("Settings")}
          </button>
          {section === "profile" && <ProfileSection />}
          {section === "account" && <AccountSection />}
          {section === "badges" && <div id="set-badges"><BadgeSettings /></div>}
          {section === "privacy" && <PrivacySection go={goOn} />}
          {section === "notifications" && <NotificationSection go={goOn} />}
          {section === "access" && <AccessSettings />}
          {section === "language" && <LanguageSettings />}
          {section === "usage" && <DataUseSettings />}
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
  const run = async (fn, done = tr("Saved|done")) => {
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

// Choices are saved one after another, in the order they were made.
let line = Promise.resolve();
let waiting = 0;
/** The account as the server last had it, while choices are being saved. */
let truth = null;

/**
 * For choices that save themselves: `save(patch, { shown, done })`. The choice shows right away
 * (`shown`, when the account's own fields differ from what's sent), and goes back if saving fails.
 */
function useAutoSave() {
  const { user, setUser } = useAuth();
  const latest = useRef(user);
  latest.current = user;
  // The next choice can come before the page has drawn this one, and goes by what's set here.
  const put = (change) => {
    latest.current = change(latest.current);
    setUser(change);
  };
  return async (patch, { shown = patch, done = tr("Saved|done") } = {}) => {
    if (!waiting) truth = latest.current;
    put((u) => u && { ...u, ...shown });
    waiting++;
    const turn = line.then(() => api("/me", { method: "PATCH", body: patch }));
    line = turn.catch(() => {});
    try {
      const me = await turn;
      waiting--;
      truth = me;
      // An answer from before the latest choice would turn that one back for a moment.
      if (!waiting) {
        put((u) => u && me);
        toast(done);
      }
      return true;
    } catch (e) {
      waiting--;
      put((u) => u && { ...u, ...Object.fromEntries(Object.keys(shown).filter((k) => u[k] === shown[k]).map((k) => [k, truth[k]])) });
      toast(tr("Not saved. {why}", { why: e.message }));
      return false;
    }
  };
}

/** A list from the server: [list, setList, error, load]. `list` is null until it's here. */
function useList(path) {
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    return api(path).then(setList).catch((e) => setError(e.message));
  }, [path]);
  useEffect(() => { load(); }, [load]);
  return [list, setList, error, load];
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

/** A row of choices, of which one is on. Arrow keys go from one to the next. */
function Segmented({ label, value, options, onChange }) {
  const at = options.findIndex(([v]) => v === value);
  const move = (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = (Math.max(at, 0) + step + options.length) % options.length;
    e.currentTarget.children[next].focus();
    onChange(options[next][0]);
  };
  return (
    <div className="segmented" role="radiogroup" aria-label={label} onKeyDown={move}>
      {options.map(([v, words], i) => (
        <button key={v} role="radio" aria-checked={value === v} tabIndex={i === Math.max(at, 0) ? 0 : -1} className={value === v ? "on" : ""} onClick={() => v !== value && onChange(v)}>
          {words}
        </button>
      ))}
    </div>
  );
}

function Choice({ id, title, hint, value, options, onChange }) {
  return (
    <div className="setting-row column" id={id && `set-${id}`}>
      <div>
        <div className="strong">{title}</div>
        {hint && <div className="muted small">{hint}</div>}
      </div>
      <Segmented label={title} value={value} options={options} onChange={onChange} />
    </div>
  );
}

/* ---------- Edit profile ---------- */

/** Changes to the profile that someone left the page without saving. */
let unsaved = null;
let hideReminder = null;
onForget(() => {
  unsaved = null;
  hideReminder?.();
});

function ProfileSection() {
  const { user, setUser } = useAuth();
  // Only what was changed, so that saving leaves alone what was changed on another device.
  const [edits, setEdits] = useState(() => unsaved || {});
  const saved = { display_name: user.display_name, bio: user.bio, website: user.website || "", pronouns: user.pronouns || "", gender: user.gender || "" };
  const f = { ...saved, ...edits };
  const changes = Object.fromEntries(Object.entries(edits).filter(([k, v]) => v !== saved[k]));
  const changed = Object.keys(changes).length > 0;
  const [state, run] = useSaver();

  const leaving = useRef(null);
  leaving.current = changed ? changes : null;
  const saving = useRef(null); // { sent, done }: what's on its way, and a promise of whether it arrived
  useEffect(() => {
    unsaved = null;
    hideReminder?.();
    const remind = () => {
      if (!hasSession()) return;
      hideReminder = toast(tr("Your profile changes aren't saved yet"), {
        action: tr("Save"),
        onAction: async () => {
          try {
            const me = await api("/me", { method: "PATCH", body: unsaved });
            unsaved = null;
            setUser((u) => u && me);
            forgetLists();
            toast(tr("Saved|done"));
          } catch (e) {
            toast(tr("Not saved. {why}", { why: e.message }));
          }
        },
      });
    };
    return () => {
      const left = leaving.current;
      if (!left || !hasSession()) return;
      unsaved = left;
      if (!saving.current) return remind();
      const { sent, done } = saving.current;
      done.then((ok) => {
        if (unsaved !== left) return; // back in the form, which has them now
        const still = Object.entries(left).filter(([k, v]) => !ok || v !== sent[k]);
        unsaved = still.length ? Object.fromEntries(still) : null;
        if (unsaved) remind();
      });
    };
  }, [setUser]);
  useEffect(() => {
    if (!changed) return;
    const warn = (e) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [changed]);
  const save = async (e) => {
    e.preventDefault();
    const done = run(() => api("/me", { method: "PATCH", body: changes }));
    saving.current = { sent: changes, done };
    const ok = await done;
    saving.current = null;
    if (!ok) return;
    forgetLists(); // your own posts in them have the old name
    // What was typed while it saved is still to be saved.
    setEdits((now) => Object.fromEntries(Object.entries(now).filter(([k, v]) => v !== changes[k])));
  };
  const fileRef = useRef(null);
  const [picked, setPicked] = useState(null);
  const upload = async (blob) => {
    const form = new FormData();
    form.append("file", blob, "avatar.jpg");
    if (await run(() => api("/me/avatar", { method: "POST", form }), tr("Photo updated"))) setPicked(null);
  };
  const set = (k) => (e) => setEdits({ ...edits, [k]: e.target.value });

  return (
    <>
      <Head title={tr("Edit profile")}>{tr("This is what people see on your profile.")}</Head>
      <div className="card setting-photo" id="set-photo">
        <Avatar user={user} size={72} />
        <div className="grow">
          <div className="strong">@{user.username}</div>
          <div className="muted">{user.display_name}</div>
        </div>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { const file = e.target.files[0]; e.target.value = ""; if (file) setPicked(file); }} />
        <button className="btn primary" disabled={state.busy} onClick={() => fileRef.current.click()}>{tr("Change photo")}</button>
        {user.avatar_url && <button className="btn" disabled={state.busy} onClick={() => run(() => api("/me/avatar", { method: "DELETE" }), tr("Photo removed"))}>{tr("Remove")}</button>}
      </div>
      {picked && <AvatarEditor file={picked} onCancel={() => setPicked(null)} onSave={upload} />}

      <form className="card stack" onSubmit={save}>
        <label id="set-name">{tr("Name")}<input value={f.display_name} maxLength={50} onChange={set("display_name")} /></label>
        <div className="two-col">
          <label id="set-pronouns">{tr("Pronouns")}<input value={f.pronouns} maxLength={30} placeholder={tr("e.g. she/her")} onChange={set("pronouns")} /></label>
          <label id="set-website">{tr("Website")}<input value={f.website} maxLength={100} placeholder="yoursite.com" onChange={set("website")} /></label>
        </div>
        <label id="set-gender">
          {tr("Gender")} <span className="muted small">{tr("Only you can see this")}</span>
          <select value={f.gender} onChange={set("gender")}>
            <option value="">{tr("Not set")}</option>
            <option value="female">{tr("Female")}</option>
            <option value="male">{tr("Male")}</option>
            <option value="nonbinary">{tr("Non-binary")}</option>
            <option value="other">{tr("Something else")}</option>
            <option value="prefer_not">{tr("Prefer not to say")}</option>
          </select>
        </label>
        <label id="set-bio">
          {tr("Bio")} <span className="muted small">{f.bio.length}/150</span>
          <textarea rows={3} maxLength={150} value={f.bio} onChange={set("bio")} />
        </label>
        <div className="row gap">
          <button className="btn primary" disabled={state.busy}>{tr("Save profile")}</button>
          {changed ? <button type="button" className="btn" disabled={state.busy} onClick={() => setEdits({})}>{tr("Undo changes")}</button> : <Link className="btn" to={`/${user.username}`}>{tr("View profile")}</Link>}
          {changed && !state.busy ? <span className="muted small">{tr("Not saved yet")}</span> : <Status state={state} />}
          {changed && state.error && <p role="alert" className="error">{state.error}</p>}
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
    ["username", tr("Username"), `@${user.username}`],
    ["email", tr("Email"), user.email || tr("Not added")],
    ["phone", tr("Phone number"), user.phone || tr("Not added")],
    ["password", tr("Password"), user.has_password ? "••••••••" : tr("Not set. You sign in another way")],
    ...(hasSecondStep(user) ? [["second-step", tr("Second step"), user.second_step ? tr("On: a code from your phone") : tr("Off")]] : []),
  ];
  return (
    <>
      <Head title={tr("Sign-in details")}>{tr("Change how you sign in. We'll ask for your password before changing anything important.")}</Head>
      <div className="card list-card">
        {rows.map(([k, label, value]) => (
          <div key={k} id={`set-${k}`} className={`cred-row ${open === k ? "open" : ""}`}>
            <button className="cred-summary" aria-expanded={open === k} onClick={() => setOpen(open === k ? null : k)}>
              <span className="cred-label">{label}</span>
              <span className="cred-value">{value}</span>
              <span className="cred-edit">{open === k ? tr("Close") : tr("Change")}</span>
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
            <span className="cred-label">{tr("Google")}</span>
            <span className="cred-value">{user.google_linked ? tr("Linked") : tr("Not linked")}</span>
            <span />
          </div>
        </div>
      </div>
    </>
  );
}

function PasswordField({ value, onChange, label = tr("Current password") }) {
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
    <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api("/me", { method: "PATCH", body: { username: name } }))) { forgetLists(); done(); } }}>
      <UsernameField value={name} onChange={setName} current={user.username} autoFocus placeholder={tr("New username")} />
      <p className="muted small">{tr("Your old links will stop working. Letters, numbers, dots and underscores only.")}</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy || name === user.username || !!usernameProblem(name)}>{tr("Change username")}</button><Status state={state} /></div>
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
        }, tr("Saved. Check your inbox for a link to confirm it"));
        setDevLink(link);
        if (ok && !link) setTimeout(done, 2500);
      }}
    >
      <label>{tr("New email")}<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus required /></label>
      <PasswordField value={pw} onChange={setPw} />
      <p className="muted small">{tr("We'll send a link to the new address. Until you open it, it shows as not verified.")}</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy}>{tr("Change email")}</button><Status state={state} /></div>
      <DevLink link={devLink} label={tr("Confirm the new email")} />
    </form>
  );
}

function PhoneForm({ done }) {
  const { user } = useAuth();
  const [phone, setPhone] = useState(user.phone || "");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(null);
  const [state, run] = useSaver();
  const send = () => run(async () => { const r = await api("/me/phone/start", { method: "POST", body: { phone } }); setSent(r); }, tr("Code sent"));
  const verify = async () => { if (await run(() => api("/me/phone/verify", { method: "POST", body: { phone, code } }), tr("Phone number saved"))) done(); };
  return (
    <div className="stack">
      {!sent ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <label>{tr("Phone number")}<input type="tel" placeholder="+60123456789" value={phone} onChange={(e) => setPhone(e.target.value)} autoFocus required /></label>
          <div className="row gap">
            <button className="btn primary" disabled={state.busy}>{tr("Send code")}</button>
            {user.phone && <button type="button" className="btn" disabled={state.busy} onClick={async () => { if (await run(() => api("/me/phone", { method: "DELETE" }), tr("Removed"))) done(); }}>{tr("Remove number")}</button>}
            <Status state={state} />
          </div>
        </form>
      ) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); verify(); }}>
          <label>{tr("Code we sent to {phone}", { phone })}<input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus required /></label>
          {sent.dev_code && <p className="muted small">{tr("Test mode: your code is <a>{dev_code}</a>", { dev_code: sent.dev_code, a: (c) => <b>{c}</b> })}</p>}
          <div className="row gap">
            <button className="btn primary" disabled={state.busy || code.length !== 6}>{tr("Confirm")}</button>
            <button type="button" className="btn" onClick={() => { setSent(null); setCode(""); }}>{tr("Use a different number")}</button>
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
      if (await run(() => api("/me/password", { method: "POST", body: { current_password: f.current, new_password: f.next } }), tr("Password changed. Other devices were signed out"))) {
        setF({ current: "", next: "", again: "" });
        setTimeout(done, 1500);
      }
    }}>
      <PasswordField value={f.current} onChange={(v) => setF({ ...f, current: v })} />
      <label>{user.has_password ? tr("New password") : tr("Password")}<input type="password" autoComplete="new-password" minLength={8} value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} required /></label>
      <label>{tr("Type it again")}<input type="password" autoComplete="new-password" value={f.again} onChange={(e) => setF({ ...f, again: e.target.value })} required /></label>
      {mismatch && <p role="alert" className="error">{tr("The passwords don't match")}</p>}
      <p className="muted small">{tr("At least 8 characters. Changing it signs you out everywhere else.")}</p>
      <div className="row gap"><button className="btn primary" disabled={state.busy || mismatch}>{user.has_password ? tr("Change password") : tr("Set password")}</button><Status state={state} /></div>
    </form>
  );
}

/* ---------- Privacy ---------- */

function PrivacySection({ go }) {
  const { user } = useAuth();
  const save = useAutoSave();
  const checking = useRef(false);
  const setPrivate = async (on) => {
    if (checking.current) return;
    checking.current = true;
    try {
      if (on || (await mayGoPublic())) save({ is_private: on });
    } catch (e) {
      toast(tr("Not saved. {why}", { why: e.message }));
    } finally {
      checking.current = false;
    }
  };
  /** Asks first when that lets people in. */
  const mayGoPublic = async () => {
    const waiting = await api("/me/follow-requests");
    return !waiting.length || (await ask(tr("Go public?"), { body: trn(waiting.length, "Everyone can see your posts, and the {n} person waiting to follow you is let in.", "Everyone can see your posts, and the {n} people waiting to follow you are let in."), confirm: tr("Go public") }));
  };
  const [closeFriends, setCloseFriends] = useState(false);
  const anyone = user.under_18 ? [] : [["everyone", tr("Everyone")]];
  return (
    <>
      <Head title={tr("Privacy")}>{tr("Decide who can see you and who can reach you. Changes save as soon as you make them.")}</Head>

      {user.under_18 && (
        <p className="card small text-links">{tr("Because you're under 18, only people you follow can start a chat with you or call you, and you don't see posts marked for adults. You can change the rest here. Nobody is told your age.")} <Link to={SAFETY_HELP}>{tr("How to stay safe")}</Link></p>
      )}

      <h3 className="settings-sub">{tr("Who can see you")}</h3>
      <div className="card list-card">
        <Toggle
          id="private"
          title={tr("Private account")}
          hint={tr("Only people you approve see your posts, followers and following. Switching to public approves everyone waiting.")}
          checked={user.is_private}
          onChange={setPrivate}
        />
        <Toggle
          id="suggestions"
          title={tr("Suggest my account to others")}
          hint={tr("Lets Human show you in “People to follow”. People can still find you by searching.")}
          checked={user.show_in_suggestions ?? true}
          onChange={(v) => save({ show_in_suggestions: v })}
        />
        <Toggle
          id="likes"
          title={tr("Hide like counts")}
          hint={tr("Others won't see how many likes your posts get. You still will.")}
          checked={user.hide_like_counts}
          onChange={(v) => save({ hide_like_counts: v })}
        />
        <button className="setting-row setting-link" id="set-close" onClick={() => setCloseFriends(true)}>
          <Icon name="star" size={20} />
          <span className="grow"><span className="strong">{tr("Close friends")}</span><span className="muted small block">{tr("Choose who sees the stories you share with close friends only.")}</span></span>
          <Icon name="forward" size={16} />
        </button>
        {closeFriends && <CloseFriends onClose={() => setCloseFriends(false)} />}
      </div>

      {user.is_private && <FollowRequests />}

      <h3 className="settings-sub">{tr("Who can reach you")}</h3>
      <div className="card list-card">
        <Choice
          id="dm"
          title={tr("Who can message you")}
          hint={tr("People you already chat with can always reply.")}
          value={user.dm_policy}
          options={[...anyone, ["following", tr("People I follow")], ["none", tr("No one new")]]}
          onChange={(v) => save({ dm_policy: v })}
        />
        <Choice
          id="calls"
          title={tr("Who can call you")}
          hint={tr("Only people you share a chat with can call at all.")}
          value={user.call_policy || "everyone"}
          options={[...anyone, ["following", tr("People I follow")], ["none", tr("No one")]]}
          onChange={(v) => save({ call_policy: v })}
        />
        <Choice
          id="tags"
          title={tr("Who can tag and credit you")}
          value={user.tag_policy}
          options={[["everyone", tr("Everyone")], ["following", tr("People I follow")], ["none", tr("No one")]]}
          onChange={(v) => save({ tag_policy: v })}
        />
        <Choice
          id="mentions"
          title={tr("Who can @mention you")}
          hint={tr("Anyone can still type your name. This decides whose mentions notify you.")}
          value={user.mention_policy || "everyone"}
          options={[["everyone", tr("Everyone")], ["following", tr("People I follow")], ["none", tr("No one")]]}
          onChange={(v) => save({ mention_policy: v })}
        />
      </div>

      <h3 className="settings-sub">{tr("Comments on your posts")}</h3>
      <div className="card list-card">
        <Choice
          id="comments"
          title={tr("Who can comment on your posts")}
          value={user.comment_policy}
          options={[["everyone", tr("Everyone")], ["followers", tr("My followers")]]}
          onChange={(v) => save({ comment_policy: v })}
        />
        <Link id="set-all-comments" className="setting-row setting-link plain" to="/me/comments">
          <Icon name="comment" size={20} />
          <span className="grow"><span className="strong">{tr("See all comments")}</span><span className="muted small block">{tr("Answer, hide or delete them in one place.")}</span></span>
          <Icon name="forward" size={16} />
        </Link>
      </div>
      <HiddenWords />

      <h3 className="settings-sub">{tr("Safety")}</h3>
      <div className="card list-card">
        <button className="setting-row setting-link" onClick={() => go("people")}>
          <Icon name="shieldAlert" size={20} />
          <span className="grow"><span className="strong">{tr("Blocked and muted")}</span><span className="muted small block">{tr("See and undo who you've blocked or muted.")}</span></span>
          <Icon name="forward" size={16} />
        </button>
        <button className="setting-row setting-link" onClick={() => go("sessions")}>
          <Icon name="devices" size={20} />
          <span className="grow"><span className="strong">{tr("Where you're signed in")}</span><span className="muted small block">{tr("Sign out a phone or computer you don't recognise.")}</span></span>
          <Icon name="forward" size={16} />
        </button>
      </div>
    </>
  );
}

/** Words that hide a new comment on your posts. */
function HiddenWords() {
  const { user } = useAuth();
  const [state, run] = useSaver();
  const [text, setText] = useState("");
  const words = user.hidden_words || [];
  const save = (list) => run(() => api("/me", { method: "PATCH", body: { hidden_words: list } }));
  const add = async (e) => {
    e.preventDefault();
    const more = text.split(/[,，、\n]/).map((w) => w.trim()).filter(Boolean);
    if (more.length && (await save([...words, ...more]))) setText("");
  };
  return (
    <div className="card" id="set-words">
      <div className="strong">{tr("Hidden words")}</div>
      <div className="muted small" id="hint-words">{tr("New comments with one of these words or phrases are hidden from everyone except the person who wrote them. They aren't told.")}</div>
      <form className="row gap words-add" onSubmit={add}>
        <input className="grow" value={text} onChange={(e) => setText(e.target.value)} placeholder={tr("Add words, with commas between them")} aria-label={tr("Hidden words")} aria-describedby="hint-words" autoCapitalize="none" />
        <button className="btn small" disabled={state.busy || !text.trim()}>{tr("Add")}</button>
      </form>
      {words.length > 0 && (
        <ul className="words-list" aria-label={tr("Hidden words")}>
          {words.map((w) => (
            <li key={w} className="word-chip">{w}<button disabled={state.busy} onClick={() => save(words.filter((x) => x !== w))} aria-label={tr("Remove {word}", { word: w })}><Icon name="close" size={14} /></button></li>
          ))}
        </ul>
      )}
      <Status state={state} />
    </div>
  );
}

function FollowRequests() {
  const [list, setList, error, load] = useList("/me/follow-requests");
  const act = async (u, action) => {
    try {
      await api(`/me/follow-requests/${u.username}/${action}`, { method: "POST" });
      setList((l) => l.filter((x) => x.id !== u.id));
    } catch (e) {
      toast(e.message);
      load();
    }
  };
  return (
    <>
      <h3 className="settings-sub">{tr("Follow requests")}</h3>
      <div className="card" id="set-requests">
        {error && <LoadError message={error} onRetry={load} />}
        {!list && !error && <RowsSkeleton count={3} avatar={40} />}
        {list?.length === 0 && <p className="muted">{tr("No requests right now.")}</p>}
        {list?.map((u) => (
          <UserRow key={u.id} user={u}>
            <button className="btn primary small" onClick={() => act(u, "accept")}>{tr("Confirm")}</button>
            <button className="btn small" onClick={() => act(u, "decline")}>{tr("Delete")}</button>
          </UserRow>
        ))}
      </div>
    </>
  );
}

/* ---------- Notifications ---------- */

const PAUSES = [[60, trn(1, "{n} hour", "{n} hours")], [480, trn(8, "{n} hour", "{n} hours")], [1440, trn(1, "{n} day", "{n} days")], [10080, trn(1, "{n} week", "{n} weeks")]];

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
        <div className="strong">{tr("Notifications on this device")}</div>
        <div className="muted small">
          {device === "unsupported"
            ? install
              ? tr("On an iPhone or iPad, notifications work once Human is on your Home Screen.")
              : tr("This browser can't show notifications.")
            : device === "blocked"
              ? isApple
                ? tr("Notifications are off for Human. Allow them in your device's Settings, under Notifications, then come back.")
                : tr("Your browser is blocking notifications from Human. Allow them in the browser's site settings, then come back.")
              : device === "on" && !pushing()
                ? tr("Shows a notification while Human is open but out of sight. Pick which kinds below, under Device.")
                : tr("Get messages, calls and activity here, even when Human is closed. Pick which kinds below, under Device.")}
        </div>
      </div>
      {install && device === "unsupported" && <button className="btn small" onClick={() => setSteps(true)}>{tr("Show me how")}</button>}
      {steps && <InstallSteps onClose={() => setSteps(false)} />}
      {deviceSupported() && device !== "blocked" && (
        <label className="switch">
          <input type="checkbox" aria-label={tr("Notifications on this device")} checked={device === "on"} onChange={async (e) => setDeviceState(await setDevice(e.target.checked))} />
          <span />
        </label>
      )}
    </div>
  );
}

const PHONE_TEXT = {
  checking: tr("Checking…"),
  unavailable: tr("Not available yet: this Human server hasn't set up phone notifications."),
  blocked: tr("Android is blocking notifications from Human. Allow them in your phone's settings."),
  on: tr("This phone gets messages, calls and activity, even when Human is closed. Pick which kinds below, under Device."),
};
PHONE_TEXT.off = PHONE_TEXT.ask = tr("Get messages, calls and activity on this phone, even when Human is closed.");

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
            <div className="strong">{tr("Stay connected in the background")}</div>
            <div className="muted small">
              {tr("Calls ring and messages arrive while Human is in the background. Uses some battery and shows a small notification. Swiping Human away from your recent apps stops it.")}
            </div>
            {on && !allows.battery && (
              <p className="small">{tr("Your phone may still cut the connection while it sleeps.")} <button className="text-btn" onClick={askBattery}>{tr("Allow it to stay on")}</button></p>
            )}
            {error && <p role="alert" className="error">{error}</p>}
          </div>
          <label className="switch">
            <input type="checkbox" aria-label={tr("Stay connected in the background")} checked={on} onChange={(e) => flip(e.target.checked)} />
            <span />
          </label>
        </div>
      )}
      {(on || push === "on") && !allows.fullScreen && (
        <div className="setting-row">
          <Icon name="phone" size={22} />
          <div className="grow">
            <div className="strong">{tr("Calls on the lock screen")}</div>
            <div className="muted small">{tr("Android only shows calls as a small notification for now. Allow full-screen notifications to see who's calling.")}</div>
          </div>
          <button className="btn small" onClick={askFullScreen}>{tr("Open settings")}</button>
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
        <div className="strong">{tr("Notifications on this phone")}</div>
        <div className="muted small">{PHONE_TEXT[state]}</div>
        {error && <p role="alert" className="error">{error}</p>}
      </div>
      {state === "blocked" && <button className="btn small" onClick={openNotificationSettings}>{tr("Open settings")}</button>}
      {["on", "off", "ask"].includes(state) && (
        <label className="switch">
          <input type="checkbox" aria-label={tr("Notifications on this phone")} checked={state === "on"} onChange={(e) => flip(e.target.checked)} />
          <span />
        </label>
      )}
    </div>
    <PhoneBackground push={state} />
    </>
  );
}

const asTime = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const asMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** The hours of every day when nothing pops up. */
function QuietHours({ user, save }) {
  const on = user.quiet_from != null;
  const [from, setFrom] = useState(asTime(user.quiet_from ?? 22 * 60));
  const [to, setTo] = useState(asTime(user.quiet_to ?? 7 * 60));
  const keep = (start, end) => {
    const [a, b, zone] = [asMinutes(start), asMinutes(end), deviceZone()];
    save({ quiet_hours: { on: true, from: a, to: b, zone } }, { shown: { quiet_from: a, quiet_to: b, quiet_zone: zone } });
  };
  // Saved on leaving the field: while someone types a time, it passes through others.
  const done = () => on && from && to && (asMinutes(from) !== user.quiet_from || asMinutes(to) !== user.quiet_to) && keep(from, to);
  return (
    <div className="setting-row column" id="set-quiet">
      <div className="row gap">
        <div className="grow">
          <div className="strong">{tr("Quiet hours")}</div>
          <div className="muted small">{tr("Every day between these times, nothing but calls pops up. You'll find it all in your list and chats.")}</div>
        </div>
        <label className="switch">
          <input type="checkbox" aria-label={tr("Quiet hours")} checked={on} onChange={(e) => (e.target.checked ? keep(from || "22:00", to || "07:00") : save({ quiet_hours: { on: false } }, { shown: { quiet_from: null, quiet_to: null, quiet_zone: null } }))} />
          <span />
        </label>
      </div>
      {on && (
        <div className="quiet-times">
          <label>{tr("From|time")} <input type="time" required value={from} onChange={(e) => setFrom(e.target.value)} onBlur={done} /></label>
          <label>{tr("To|time")} <input type="time" required value={to} onChange={(e) => setTo(e.target.value)} onBlur={done} /></label>
        </div>
      )}
    </div>
  );
}

function NotificationSection({ go }) {
  const { user } = useAuth();
  const save = useAutoSave();
  const pause = (minutes, done) => save({ pause_minutes: minutes }, { shown: { notify_paused_until: minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null }, done });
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
      <Head title={tr("Notifications")}>{tr("Pick what's worth interrupting you for, and where. Changes save as soon as you make them.")}</Head>

      <div className="card list-card">
        <div className="setting-row column" id="set-pause">
          <div>
            <div className="strong">{tr("Pause all")}</div>
            <div className="muted small">
              {paused
                ? tr("Paused until {until}. Nothing but calls pops up, and nothing gets emailed; your list still fills up.", { until: new Date(user.notify_paused_until).toLocaleString(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }) })
                : tr("Take a break. Until the time's up, nothing but calls pops up and nothing gets emailed; your list still fills up.")}
            </div>
          </div>
          {paused ? (
            <div className="pause-choices"><button className="btn small primary" onClick={() => pause(0, tr("Notifications back on"))}>{tr("Turn back on")}</button></div>
          ) : (
            <div className="pause-choices" role="group" aria-label={tr("Pause all")}>
              {PAUSES.map(([m, label]) => <button key={m} className="btn small" onClick={() => pause(m, tr("Paused for {label}", { label }))}>{label}</button>)}
            </div>
          )}
        </div>

        <QuietHours user={user} save={save} />

        {isNative ? <PhoneNotifications /> : <BrowserPopups />}

        <Choice
          id="from"
          title={tr("Whose activity pops up")}
          hint={tr("Likes, comments, mentions and new followers from anyone else still reach your list, without popping up.")}
          value={user.notify_from || "everyone"}
          options={[["everyone", tr("Everyone")], ["following", tr("People I follow")]]}
          onChange={(v) => save({ notify_from: v })}
        />

        <div className="setting-row column" id="set-email">
          <div>
            <div className="strong">{tr("Email summary")}</div>
            <div className="muted small">
              {user.email && user.email_verified
                ? tr("A short round-up of what you haven't seen, including new posts from people you follow, sent to {email}. Only sent when there's something new.", { email: user.email })
                : user.email
                  ? tr("Confirm your email address first, then we can send you a summary.")
                  : tr("Add an email address first, then we can send you a summary.")}
              {(!user.email || !user.email_verified) && (
                <> <button className="text-btn" onClick={() => go("account", "email")}>{tr("Go to sign-in details")}</button></>
              )}
            </div>
          </div>
          <Segmented label={tr("Email summary")} value={digest} options={[["off", tr("Off")], ["daily", tr("Daily")], ["weekly", tr("Weekly")]]} onChange={(v) => save({ email_digest: v })} />
        </div>
      </div>

      <h3 className="settings-sub" id="set-kinds">{tr("What you hear about")}</h3>
      <p className="muted small settings-note">
        {tr("<a>In app</a> puts it in your notifications list; turning it off stops that kind everywhere. <b>Device</b> pops up on this device. <c>Email</c> includes it in your summary. To hear about someone's new posts, tap the bell on their profile.", { a: (c) => <b>{c}</b>, b: (c) => <b>{c}</b>, c: (c) => <b>{c}</b> })}
      </p>
      {KINDS.map(([group, kinds]) => {
        const keys = kinds.map(([k]) => k);
        const allOn = keys.every((k) => !lists.app.has(k));
        return (
          <div key={group} className="card ntable" role="table" aria-label={group}>
            <div className="ntable-row ntable-head" role="row">
              <span className="grow strong" role="columnheader">{group}</span>
              <span role="columnheader">{tr("In app")}</span>
              <span role="columnheader">{tr("Device")}</span>
              <span role="columnheader">{tr("Email")}</span>
            </div>
            {kinds.map(([k, label]) => {
              const inApp = !lists.app.has(k);
              return (
                <div key={k} className={inApp ? "ntable-row" : "ntable-row is-off"} role="row">
                  <span className="grow" role="cell">{label}</span>
                  <span role="cell"><Cell on={inApp} label={tr("{label}: in app", { label })} onChange={(v) => flip("app", [k], v)} /></span>
                  <span role="cell"><Cell on={inApp && !lists.push.has(k)} label={tr("{label}: device", { label })} disabled={!inApp} onChange={(v) => flip("push", [k], v)} /></span>
                  <span role="cell"><Cell on={inApp && !lists.email.has(k)} label={tr("{label}: email", { label })} disabled={!inApp} onChange={(v) => flip("email", [k], v)} /></span>
                </div>
              );
            })}
            <div className="ntable-foot" role="row">
              <span role="cell">
              <button className="text-btn small" onClick={() => flip("app", keys, !allOn)}>
                {allOn ? tr("Turn off all {group}", { group: group.toLowerCase() }) : tr("Turn on all {group}", { group: group.toLowerCase() })}
              </button>
              </span>
            </div>
          </div>
        );
      })}
    </>
  );
}

/* ---------- Accessibility ---------- */

const TEXT_SIZES = [["normal", tr("Normal")], ["large", tr("Large")], ["larger", tr("Larger")], ["largest", tr("Largest")]];

const DATA_USE = [["auto", tr("Automatic")], ["less", tr("Use less")], ["full", tr("Full quality")]];

function DataUseSettings() {
  const [now, setNow] = useState(dataUse);
  const less = useUsesLess();
  const set = (to) => {
    setDataUse(to);
    setNow(to);
  };
  return (
    <>
      <Head title={tr("Data use")}>{tr("How much mobile data Human uses on this device.")}</Head>
      <div className="card list-card">
        <Choice id="usage" title={tr("Photos and videos")} hint={tr("Automatic uses less when your connection is slow or your phone is saving data.")} value={now} options={DATA_USE} onChange={set} />
        <div className="setting-row column">
          <div>
            <div className="strong" role="status">{less ? tr("Using less data now") : tr("Using full quality now")}</div>
            <div className="muted small">{tr("Using less means smaller photos and videos, and videos in your feed wait until you tap them. Photos you send are smaller too. A photo you open still comes in full.")}</div>
          </div>
        </div>
      </div>
    </>
  );
}

function AccessSettings() {
  const [now, setNow] = useState(access);
  const device = deviceWants();
  const set = (patch) => {
    setAccess(patch);
    setNow(access());
  };
  return (
    <>
      <Head title={tr("Accessibility")}>{tr("Make Human easier to see, hear and use. These stay on this device and change right away.")}</Head>
      <div className="card list-card">
        <Choice id="text" title={tr("Text size")} hint={tr("Comes on top of the text size of your browser.")} value={now.text} options={TEXT_SIZES} onChange={(text) => set({ text })} />
        <Toggle
          id="contrast"
          title={tr("Stronger contrast")}
          hint={device.contrast ? tr("On, because this device asks for more contrast.") : tr("Darker grey text and clearer edges around buttons and boxes.")}
          checked={now.contrast || device.contrast}
          disabled={device.contrast}
          onChange={(contrast) => set({ contrast })}
        />
        <Toggle
          id="still"
          title={tr("Less motion")}
          hint={device.still ? tr("On, because this device asks for less motion.") : tr("No sliding or fading, and videos and stories wait until you press Play.")}
          checked={now.still || device.still}
          disabled={device.still}
          onChange={(still) => set({ still })}
        />
        <Toggle
          id="autoplay"
          title={tr("Videos and stories start by themselves")}
          hint={now.still || device.still ? tr("Off while Less motion is on.") : tr("Turn this off to start each one yourself.")}
          checked={now.autoplay && !now.still && !device.still}
          disabled={now.still || device.still}
          onChange={(autoplay) => set({ autoplay })}
        />
        <Toggle id="subtitles" title={tr("Subtitles")} hint={tr("Shown on every video that has them.")} checked={now.subtitles} onChange={(subtitles) => set({ subtitles })} />
        <Toggle
          id="shortcuts"
          title={tr("Single-key shortcuts")}
          hint={tr("Letters like L to like a short and M to mute. Turn them off if you use voice control or press keys by accident.")}
          checked={now.shortcuts}
          onChange={(shortcuts) => set({ shortcuts })}
        />
      </div>
    </>
  );
}

/* ---------- Language ---------- */

function LanguageSettings() {
  const [state, run] = useSaver();
  const [now, setNow] = useState(chosenLanguage() || "");
  const choose = async (code) => {
    if (onAnyCall() && !(await ask(tr("Change the language now?"), { body: tr("The page reloads, which ends your call."), confirm: tr("Change") }))) return;
    const before = now;
    setNow(code);
    if (await run(() => api("/me", { method: "PATCH", body: { language: code, device_language: code || deviceLanguage } }))) {
      rememberLanguage(code);
      showLanguage();
    } else setNow(before);
  };
  const names = Object.fromEntries(LANGUAGES.map((l) => [l.code, l.name]));
  const options = [["", tr("Same as this device"), names[deviceLanguage]], ...LANGUAGES.map((l) => [l.code, l.name])];
  return (
    <>
      <Head title={tr("Language")}>{tr("For the app, and for the emails and notifications we send you. What people post stays in the language they wrote it in.")}</Head>
      <div className="card stack-tight" id="set-language" role="radiogroup" aria-label={tr("Language")}>
        {options.map(([code, label, extra]) => (
          <label key={code} className="radio-row">
            <input type="radio" name="language" checked={now === code} disabled={state.busy} onChange={() => choose(code)} />
            <span lang={code || undefined}>{label}</span>
            {extra && <span className="muted small" lang={deviceLanguage}>{extra}</span>}
          </label>
        ))}
      </div>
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
      <Head title={tr("Your time")}>
        {tr("Human has no algorithm trying to keep you here. If you'd like a nudge, pick a daily limit and we'll tell you when you pass it.")}
      </Head>
      <div className="card stack" id="set-limit">
        <div className="time-today">
          <span className="time-big">{used < 1 ? "<1" : used}</span>
          <span className="muted">{trn(used, "minute here today on this device", "minutes here today on this device")}</span>
        </div>
        <Segmented label={tr("Daily reminder")} value={limit} options={[0, 15, 30, 45, 60].map((m) => [m, m ? tr("{m} min", { m }) : tr("Off")])} onChange={choose} />
      </div>
    </>
  );
}

/* ---------- Blocked and muted ---------- */

function PeopleSection() {
  return (
    <>
      <Head title={tr("Blocked and muted")} />
      <PeopleList
        id="blocked"
        title={tr("Blocked")}
        path="/me/blocked"
        empty={tr("You haven't blocked anyone.")}
        hint={tr("Blocked people can't find your profile, see your posts or message you.")}
        action={tr("Unblock")}
        undo={(u) => api(`/users/${u.username}/block`, { method: "DELETE" })}
      />
      <PeopleList
        id="muted"
        title={tr("Muted")}
        path="/me/muted"
        empty={tr("You haven't muted anyone.")}
        hint={tr("You won't see posts or stories from muted accounts. They aren't told.")}
        action={tr("Unmute")}
        undo={(u) => api(`/users/${u.username}/mute`, { method: "DELETE" })}
      />
    </>
  );
}

function PeopleList({ id, title, path, empty, hint, action, undo }) {
  const [list, setList, error, load] = useList(path);
  const remove = async (u) => {
    try {
      await undo(u);
    } catch (e) {
      return toast(e.message);
    }
    forgetLists(); // their posts belong in them again
    setList((l) => l.filter((x) => x.id !== u.id));
  };
  return (
    <>
      <h3 className="settings-sub">{title}</h3>
      <div className="card" id={`set-${id}`}>
        <p className="muted small">{hint}</p>
        {error && <LoadError message={error} onRetry={load} />}
        {!list && !error && <RowsSkeleton count={3} avatar={40} />}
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
  if (!ua) return tr("Unknown device");
  const os = /iPhone|iPad/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : tr("Device");
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /python|curl/i.test(ua) ? tr("Script") : tr("Browser");
  return tr("{br} on {os}", { br, os });
}

function SessionSection() {
  const logOut = useLogOut();
  const [list, , error, load] = useList("/me/sessions");
  /** Signs out one other device, or all of them. */
  const end = async (id) => {
    try {
      await api(id ? `/me/sessions/${id}` : "/me/sessions", { method: "DELETE" });
      toast(tr("Signed out"));
    } catch (e) {
      toast(e.message);
    }
    load();
  };
  const others = list?.filter((x) => !x.current).length || 0;
  return (
    <>
      <Head title={tr("Where you're signed in")}>{tr("If you don't recognise a device, sign it out and change your password.")}</Head>
      <div className="card list-card" id="set-sessions">
        {error && <LoadError message={error} onRetry={load} />}
        {!list && !error && <RowsSkeleton count={3} avatar={40} />}
        {list?.map((x) => (
          <div key={x.id} className="setting-row">
            <div className="session-icon" aria-hidden="true">{/iPhone|Android/.test(x.user_agent) ? "▯" : "▭"}</div>
            <div className="grow">
              <div className="strong">{device(x.user_agent)} {x.current && <span className="pill ok">{tr("This device")}</span>}</div>
              <div className="muted small">{x.ip || tr("Unknown place")} · {tr("active {last_seen} · signed in {when}", { last_seen: timeAgo(x.last_seen), when: timeAgo(x.created_at) })}</div>
            </div>
            {!x.current && <button className="btn small" onClick={() => end(x.id)}>{tr("Sign out")}</button>}
          </div>
        ))}
      </div>
      <div className="row gap">
        <button className="btn" disabled={!others} onClick={() => end()}>{tr("Sign out all other devices")}</button>
        <button className="btn danger" onClick={async () => (await ask(tr("Log out on every device?"), { body: tr("Including this one."), confirm: tr("Log out everywhere"), danger: true })) && logOut(true)}>{tr("Log out everywhere")}</button>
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
    const data = await collectData(user, (done, total) => setProgress(tr("Reading chat {i} of {total}…", { i: done + 1, total }))).finally(() => setProgress(""));
    const file = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    await saveFile(file, `human-${user.username}-${new Date().toISOString().slice(0, 10)}.json`);
  }, isNative ? tr("Saved to your phone") : tr("Downloaded"));
  const del = async () => {
    if (await run(() => api("/me/delete", { method: "POST", body: { confirm, password: pw } }), tr("Deleted"))) logOut();
  };
  return (
    <>
      <Head title={tr("Your data")}>{tr("It's yours. Take it with you, or take it away.")}</Head>
      {progress && <p className="muted small" role="status">{progress}</p>}
      <div className="card setting-row" id="set-download">
        <div className="grow">
          <div className="strong">{tr("Download your data")}</div>
          <div className="muted small">{tr("Your profile, posts, stories, comments, messages and who you follow, as one file. Encrypted messages are opened on this device, so keep the file somewhere safe. Links to photos and videos in it work for 7 days.")}</div>
        </div>
        <button className="btn primary" disabled={state.busy} onClick={download}>{progress ? tr("Preparing…") : tr("Download")}</button>
      </div>
      <div className="card danger-zone stack" id="set-delete">
        <div className="strong">{tr("Delete your account")}</div>
        <p className="muted small">{tr("This removes your profile, posts, comments, messages and stories for good. It can't be undone.")}</p>
        {!asking ? (
          <div><button className="btn danger" onClick={() => setAsking(true)}>{tr("Delete my account…")}</button></div>
        ) : (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); del(); }}>
            <label>{tr("Type <a>{name}</a> to confirm", { name: user.username, a: (c) => <b>{c}</b> })}<input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus /></label>
            <PasswordField value={pw} onChange={setPw} label={tr("Your password")} />
            <div className="row gap">
              <button className="btn danger" disabled={state.busy || confirm.trim().replace(/^@/, "").toLowerCase() !== user.username}>{tr("Delete forever")}</button>
              <button type="button" className="btn" onClick={() => setAsking(false)}>{tr("Cancel")}</button>
            </div>
          </form>
        )}
      </div>
      <Status state={state} />
    </>
  );
}
