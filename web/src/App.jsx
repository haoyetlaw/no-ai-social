import { useState } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { useAuth } from "./lib/auth";
import Layout from "./components/Layout";
import Admin from "./pages/Admin";
import AuthPage from "./pages/AuthPage";
import Explore from "./pages/Explore";
import Home from "./pages/Home";
import Activity from "./pages/Activity";
import Messages from "./pages/Messages";
import PostPage from "./pages/PostPage";
import Profile from "./pages/Profile";
import Reels from "./pages/Reels";
import Search from "./pages/Search";
import Settings from "./pages/Settings";
import TagPage from "./pages/TagPage";
import Prompt from "./pages/Prompt";
import { ResetPasswordPage, VerifyEmailPage } from "./pages/EmailPages";
import { HelpArticle, HelpHome } from "./pages/Help";
import { GuestTicketPage, NewTicket, SupportList, TicketPage } from "./pages/Support";
import { FEATURES } from "./lib/features";
import { rememberReturnPath, takeReturnPath } from "./lib/join";
import { SplashSkeleton } from "./components/Skeleton";

export default function App() {
  const { user, loading } = useAuth();
  if (loading) return <SplashSkeleton />;

  if (!user) {
    // Logged-out visitors can look around: the public feed, Explore, Shorts, search,
    // posts, tags and profiles. Anything that needs an account sends them to log in.
    return (
      <Routes>
        <Route path="/login" element={<AuthPage mode="login" />} />
        <Route path="/signup" element={<AuthPage mode="signup" />} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        {["/activity", "/messages/*", "/settings", "/prompt/*", "/admin", "/support", "/support/:id"].map((path) => (
          <Route key={path} path={path} element={<LoginFirst />} />
        ))}
        <Route element={<Layout />}>
          <Route index element={<Home />} />
          <Route path="search" element={<Search />} />
          <Route path="explore" element={<Explore />} />
          <Route path="reels" element={<Reels />} />
          <Route path="p/:id" element={<PostPage />} />
          <Route path="tags/:tag" element={<TagPage />} />
          <Route path="help" element={<HelpHome />} />
          <Route path="help/:slug" element={<HelpArticle />} />
          <Route path="support/new" element={<NewTicket />} />
          <Route path="support/guest/:id" element={<GuestTicketPage />} />
          <Route path=":username" element={<Profile />} />
        </Route>
      </Routes>
    );
  }

  return (
    <Routes>
      {/* Where you land after logging in. New accounts go finish their profile. */}
      <Route path="/login" element={<BackToWhereYouWere />} />
      <Route path="/signup" element={<BackToWhereYouWere />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="search" element={<Search />} />
        <Route path="explore" element={<Explore />} />
        <Route path="reels" element={<Reels />} />
        <Route path="activity" element={<Activity />} />
        <Route path="messages" element={<Messages />} />
        <Route path="messages/:id" element={<Messages />} />
        <Route path="p/:id" element={<PostPage />} />
        <Route path="tags/:tag" element={<TagPage />} />
        <Route path="prompt" element={FEATURES.dailyPrompt ? <Prompt /> : <Navigate to="/" replace />} />
        <Route path="prompt/:day" element={FEATURES.dailyPrompt ? <Prompt /> : <Navigate to="/" replace />} />
        <Route path="settings" element={<Settings />} />
        <Route path="help" element={<HelpHome />} />
        <Route path="help/:slug" element={<HelpArticle />} />
        <Route path="support" element={<SupportList />} />
        <Route path="support/new" element={<NewTicket />} />
        <Route path="support/guest/:id" element={<GuestTicketPage />} />
        <Route path="support/:id" element={<TicketPage />} />
        <Route path="admin" element={user.role === "admin" ? <Admin /> : <Navigate to="/" replace />} />
        <Route path=":username" element={<Profile />} />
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

/** Right after logging in: back to the page the visitor was on, or Home. */
function BackToWhereYouWere() {
  const [to] = useState(takeReturnPath);
  return <Navigate to={to} replace />;
}
