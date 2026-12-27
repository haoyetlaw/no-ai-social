// Grey placeholders shaped like the content that's on its way, so the page keeps its
// layout while loading instead of jumping when the real thing arrives.
import Brand from "./Brand";
import { tr } from "../lib/tr";

const range = (n) => Array.from({ length: n }, (_, i) => i);

/** One shimmering block. `w`/`h` take any CSS size. */
export function Sk({ w, h, circle, className = "", style }) {
  return <span className={`sk ${circle ? "sk-circle" : ""} ${className}`} style={{ width: w, height: h ?? (circle ? w : undefined), ...style }} aria-hidden="true" />;
}

/** Screen-reader text plus the busy flag, wrapped round any skeleton. */
function Busy({ label = tr("Loading"), className = "", children }) {
  return (
    <div className={className} role="status" aria-busy="true" aria-live="polite">
      <span className="sr-only">{label}…</span>
      {children}
    </div>
  );
}

/** A post in the feed: avatar and name, a square of media, then actions and a caption. */
export function PostSkeleton({ text = false }) {
  return (
    <div className="sk-card">
      <div className="sk-card-head sk-row">
        <Sk circle w={36} />
        <div className="sk-stack"><Sk className="sk-line" w="34%" /></div>
      </div>
      {text ? (
        <div className="sk-card-foot"><Sk className="sk-line" w="92%" /><Sk className="sk-line" w="80%" /><Sk className="sk-line" w="56%" /></div>
      ) : (
        <>
          <Sk className="sk-block" style={{ aspectRatio: "1", borderRadius: 0 }} />
          <div className="sk-card-foot">
            <div className="sk-row"><Sk w={24} h={24} /><Sk w={24} h={24} /><Sk w={24} h={24} /></div>
            <Sk className="sk-line" w="70%" />
            <Sk className="sk-line" w="45%" />
          </div>
        </>
      )}
    </div>
  );
}

export function FeedSkeleton({ count = 2 }) {
  return (
    <Busy label={tr("Loading posts")}>
      {range(count).map((i) => <PostSkeleton key={i} text={i % 3 === 2} />)}
    </Busy>
  );
}

/** A square grid of thumbnails, like a profile or tag page. */
export function GridSkeleton({ count = 9 }) {
  return (
    <Busy label={tr("Loading posts")} className="sk-grid">
      {range(count).map((i) => <Sk key={i} />)}
    </Busy>
  );
}

/** Taller tiles, like Explore's mixed results. */
export function TileSkeleton({ count = 8 }) {
  return (
    <Busy label={tr("Loading")} className="sk-tiles">
      {range(count).map((i) => <Sk key={i} />)}
    </Busy>
  );
}

/** Rows with an avatar and two lines: people, notifications, chats, comments. */
export function RowsSkeleton({ count = 5, avatar = 44, thumb = false }) {
  return (
    <Busy label={tr("Loading")} className="sk-list">
      {range(count).map((i) => (
        <div key={i} className="sk-row">
          <Sk circle w={avatar} />
          <div className="sk-stack">
            <Sk className="sk-line" w={`${55 - (i % 3) * 10}%`} />
            <Sk className="sk-line" w={`${35 + (i % 2) * 15}%`} />
          </div>
          {thumb && <Sk w={44} h={44} />}
        </div>
      ))}
    </Busy>
  );
}

/** A profile header with its grid underneath. */
export function ProfileSkeleton() {
  return (
    <Busy label={tr("Loading profile")}>
      <div className="sk-profile">
        <Sk circle w="clamp(84px, 18vw, 150px)" />
        <div className="sk-stack" style={{ gap: 12 }}>
          <Sk className="sk-line lg" w="40%" />
          <div className="sk-row"><Sk className="sk-line" w={60} /><Sk className="sk-line" w={70} /><Sk className="sk-line" w={70} /></div>
          <Sk className="sk-line" w="60%" />
          <Sk className="sk-line" w="45%" />
        </div>
      </div>
      <GridSkeleton count={6} />
    </Busy>
  );
}

/** Message bubbles in a conversation. */
export function ChatSkeleton() {
  return (
    <Busy label={tr("Loading messages")} className="sk-chat">
      {range(6).map((i) => <Sk key={i} />)}
    </Busy>
  );
}

/** The very first paint, before we know who you are. */
export function SplashSkeleton() {
  return (
    <div className="sk-splash" role="status" aria-busy="true">
      <Brand size={40} />
    </div>
  );
}
