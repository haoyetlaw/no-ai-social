import { Navigate, Route, Routes } from "react-router-dom";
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
import GuestShell from "./components/GuestShell";

export default function App() {
  const { user, loading } = useAuth();
  if (loading) return <div className="splash brand big">Human</div>;

  if (!user) {
    return (
      <Routes>
        <Route path="/signup" element={<AuthPage mode="signup" />} />
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route element={<GuestShell />}>
          <Route path="/help" element={<HelpHome />} />
          <Route path="/help/:slug" element={<HelpArticle />} />
          <Route path="/support/new" element={<NewTicket />} />
          <Route path="/support/guest/:id" element={<GuestTicketPage />} />
          <Route path="/support/*" element={<Navigate to="/login" replace />} />
        </Route>
        <Route path="*" element={<AuthPage mode="login" />} />
      </Routes>
    );
  }

  return (
    <Routes>
      {/* Where you land after logging in. New accounts go finish their profile. */}
      <Route path="/login" element={<Navigate to="/" replace />} />
      <Route path="/signup" element={<Navigate to="/" replace />} />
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
        <Route path="prompt" element={<Prompt />} />
        <Route path="prompt/:day" element={<Prompt />} />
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
