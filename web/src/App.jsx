import { useEffect, useState } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "./lib/auth";
import { dataUse, whenQuiet } from "./lib/data";
import { lazyPage } from "./lib/lazyPage";
import Layout from "./components/Layout";
import { BirthdayGate } from "./components/Birthday";
import Explore from "./pages/Explore";
import Home from "./pages/Home";
import Search from "./pages/Search";
import { ResetPasswordPage, UnsubscribePage, VerifyEmailPage } from "./pages/EmailPages";
import { AppealPage, MyDecisions } from "./pages/Decisions";
import NotFound from "./pages/NotFound";
import { PageTitles, ScrollToTop } from "./lib/nav";
import { FEATURES } from "./lib/features";
import { isTeam } from "./lib/moderation";
import { rememberReturnPath, takeReturnPath } from "./lib/join";
import { SplashSkeleton } from "./components/Skeleton";

// Opened less often: their code loads on first visit.
const AuthPage = lazyPage(() => import("./pages/AuthPage"));
const Admin = lazyPage(() => import("./pages/Admin"));
const PostComments = lazyPage(() => import("./pages/PostComments"));
const Numbers = lazyPage(() => import("./pages/Numbers"));
const SeriesPage = lazyPage(() => import("./pages/SeriesPage"));
const Activity = lazyPage(() => import("./pages/Activity"));
const Messages = lazyPage(() => import("./pages/Messages"));
const PostPage = lazyPage(() => import("./pages/PostPage"));
const Profile = lazyPage(() => import("./pages/Profile"));
const Reels = lazyPage(() => import("./pages/Reels"));
const Settings = lazyPage(() => import("./pages/Settings"));
const TagPage = lazyPage(() => import("./pages/TagPage"));
const Prompt = lazyPage(() => import("./pages/Prompt"));
const Welcome = lazyPage(() => import("./pages/Welcome"));
const Invite = lazyPage(() => import("./pages/Invite"));
const AppSignIn = lazyPage(() => import("./pages/AppSignIn"));
const oneOf = (load, name) => lazyPage(() => load().then((m) => ({ default: m[name] })));
const LinkDevicePage = oneOf(() => import("./components/LinkDevice"), "LinkDevicePage");
const help = () => import("./pages/Help");
const HelpArticle = oneOf(help, "HelpArticle");
const HelpHome = oneOf(help, "HelpHome");
const support = () => import("./pages/Support");
const GuestTicketPage = oneOf(support, "GuestTicketPage");
const NewTicket = oneOf(support, "NewTicket");
const SupportList = oneOf(support, "SupportList");
const TicketPage = oneOf(support, "TicketPage");
const legal = () => import("./pages/Legal");
const PrivacyPage = oneOf(legal, "PrivacyPage");
const TermsPage = oneOf(legal, "TermsPage");

export default function App() {
  return (
    <>
      <ScrollToTop />
      <PageTitles />
      <BannedSignIn />
      <Pages />
    </>
  );
}

/** Signing in to a banned account shows why it was banned, whichever way they signed in. */
function BannedSignIn() {
  const navigate = useNavigate();
  useEffect(() => {
    const show = (e) => navigate(`/support/appeal?key=${encodeURIComponent(e.detail)}`);
    window.addEventListener("account-banned", show);
    return () => window.removeEventListener("account-banned", show);
  }, [navigate]);
  return null;
}

/** Where people go from Home, so it opens at once. Not when every kilobyte counts. */
const NEXT = { member: [PostPage, Profile, Reels, Messages, Activity], visitor: [AuthPage, PostPage, Profile, Reels] };

function Pages() {
  const { user, loading } = useAuth();
  const { pathname } = useLocation();
  const who = loading ? null : user ? "member" : "visitor";
  useEffect(() => {
    if (!who) return;
    return whenQuiet(async () => {
      if (dataUse() === "less" || navigator.connection?.saveData) return;
      for (const page of NEXT[who]) await page.preload();
    }, 3000);
  }, [who]);
  if (loading) return <SplashSkeleton />;

  if (!user) {
    // Logged-out visitors can look around: the public feed, Explore, Shorts, search,
    // posts, tags and profiles. Anything that needs an account sends them to log in.
    return (
      <Routes>
        <Route path="/login" element={<AuthPage mode="login" />} />
        <Route path="/signup" element={<AuthPage mode="signup" />} />
        <Route path="/app-signin" element={<AppSignIn />} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/unsubscribe" element={<UnsubscribePage />} />
        <Route path="/invite/:code" element={<Invite />} />
        {["/activity", "/messages/*", "/settings", "/link-device", "/prompt/*", "/me/numbers", "/me/comments", "/admin", "/support", "/support/:id", "/welcome"].map((path) => (
          <Route key={path} path={path} element={<LoginFirst />} />
        ))}
        <Route element={<Layout />}>
          <Route index element={<Home />} />
          <Route path="search" element={<Search />} />
          <Route path="explore" element={<Explore />} />
          <Route path="reels" element={<Reels />} />
          <Route path="p/:id" element={<PostPage />} />
          <Route path="series/:id" element={<SeriesPage />} />
          <Route path="tags/:tag" element={<TagPage />} />
          <Route path="terms" element={<TermsPage />} />
        <Route path="privacy" element={<PrivacyPage />} />
        <Route path="help" element={<HelpHome />} />
          <Route path="help/:slug" element={<HelpArticle />} />
          <Route path="support/new" element={<NewTicket />} />
          <Route path="support/appeal" element={<AppealPage />} />
          <Route path="support/guest/:id" element={<GuestTicketPage />} />
          <Route path=":username" element={<Profile />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    );
  }

  // The terms and the privacy policy stay readable while deciding.
  if (user.needs_birthday && !["/terms", "/privacy"].includes(pathname)) return <BirthdayGate />;

  return (
    <Routes>
      {/* Where you land after logging in. New accounts get the welcome steps first. */}
      <Route path="/login" element={<BackToWhereYouWere />} />
      <Route path="/signup" element={<BackToWhereYouWere />} />
      <Route path="/welcome" element={<Welcome />} />
      <Route path="/app-signin" element={<AppSignIn />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/unsubscribe" element={<UnsubscribePage />} />
      <Route path="/invite/:code" element={<Invite />} />
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="search" element={<Search />} />
        <Route path="explore" element={<Explore />} />
        <Route path="reels" element={<Reels />} />
        <Route path="activity" element={<Activity />} />
        <Route path="messages" element={<Messages />} />
        <Route path="messages/:id" element={<Messages />} />
        <Route path="p/:id" element={<PostPage />} />
        <Route path="series/:id" element={<SeriesPage />} />
        <Route path="me/comments" element={<PostComments />} />
        <Route path="me/numbers" element={<Numbers />} />
        <Route path="tags/:tag" element={<TagPage />} />
        <Route path="prompt" element={FEATURES.dailyPrompt ? <Prompt /> : <Navigate to="/" replace />} />
        <Route path="prompt/:day" element={FEATURES.dailyPrompt ? <Prompt /> : <Navigate to="/" replace />} />
        <Route path="settings" element={<Settings />} />
        <Route path="link-device" element={<LinkDevicePage />} />
        <Route path="terms" element={<TermsPage />} />
        <Route path="privacy" element={<PrivacyPage />} />
        <Route path="help" element={<HelpHome />} />
        <Route path="help/:slug" element={<HelpArticle />} />
        <Route path="support" element={<SupportList />} />
        <Route path="support/decisions" element={<MyDecisions />} />
        <Route path="support/appeal" element={<AppealPage />} />
        <Route path="support/new" element={<NewTicket />} />
        <Route path="support/guest/:id" element={<GuestTicketPage />} />
        <Route path="support/:id" element={<TicketPage />} />
        <Route path="admin" element={isTeam(user) ? <Admin /> : <Navigate to="/" replace />} />
        <Route path=":username" element={<Profile />} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}

/** A page that needs an account: log in first, then come back here. */
function LoginFirst() {
  const location = useLocation();
  rememberReturnPath(location.pathname + location.search);
  return <Navigate to="/login" replace />;
}

/** Right after logging in: back to the page the visitor was on, or Home. Welcome does it for new people. */
function BackToWhereYouWere() {
  const { justJoined } = useAuth();
  const [to] = useState(() => (justJoined ? "/welcome" : takeReturnPath()));
  return <Navigate to={to} replace />;
}
