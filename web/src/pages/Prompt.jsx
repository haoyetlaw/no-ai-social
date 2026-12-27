import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../lib/api";
import { plural } from "../lib/format";
import { useOnScreen, usePaged } from "../lib/hooks";
import CreateWindow from "../components/CreateWindow";
import Icon from "../components/Icon";
import PostCard from "../components/PostCard";
import { PromptCard, usePrompt } from "../components/HumanSignals";
import { FeedSkeleton } from "../components/Skeleton";

const dayLabel = (day, today) => {
  if (day === today) return "Today";
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
};

/** The daily prompt: today's (locked until you answer) or any of the last two weeks. */
export default function Prompt() {
  const { day: param } = useParams();
  const today = usePrompt();
  const [creating, setCreating] = useState(null);
  const [days, setDays] = useState([]);
  const day = param || today?.day;
  const [head, setHead] = useState(null);
  const answers = usePaged(async (cursor) => {
    if (!day) return { items: [], next: null };
    const r = await api(`/prompt/${day}/answers${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
    setHead(r);
    return { items: r.items, next: r.next_cursor };
  }, [day, today?.answered]);
  const sentinel = useOnScreen(() => answers.hasMore && answers.more());
  useEffect(() => {
    api("/prompt/days").then(setDays).catch(() => {});
  }, [today?.answered]);
  const isToday = day && today && day === today.day;

  return (
    <div className="home-layout">
      <div className="page feed-page prompt-page">
        {isToday ? (
          <PromptCard prompt={today} onAnswer={setCreating} />
        ) : head && (
          <section className="prompt-card done">
            <div className="prompt-top">
              <span className="prompt-kicker"><Icon name="sun" size={14} /> {dayLabel(head.day, today?.day)}'s prompt</span>
            </div>
            <h2 className="prompt-text">{head.text}</h2>
            <div className="muted small">{plural(head.answer_count, "answer")}</div>
          </section>
        )}
        {head?.locked && (
          <div className="prompt-locked card center stack">
            <Icon name="lock" size={30} />
            <h2>{head.answer_count ? "Answer to unlock" : "Be the first to answer"}</h2>
            <p className="muted">
              {head.answer_count
                ? `${head.answer_count === 1 ? "One person has" : `${head.answer_count} people have`} answered today. Answer too and you'll see what everyone made, untouched by anyone else's.`
                : "Nobody has answered yet. Yours will be the first thing people see."}
            </p>
          </div>
        )}
        {!head?.locked && answers.items.map((p) => <PostCard key={p.id} post={p} onDeleted={() => { answers.reload(); return answers.reload; }} />)}
        {!head?.locked && !answers.loading && head && answers.items.length === 0 && (
          <p className="muted center">No answers {isToday ? "yet" : "that day"}.</p>
        )}
        {answers.loading && <FeedSkeleton count={1} />}
        <div ref={sentinel} />
        {creating && <CreateWindow initialType={creating} prompt={today} onClose={() => setCreating(null)} />}
      </div>
      <aside className="home-rail prompt-rail">
        <div className="rail-card">
          <div className="section-label">Past prompts</div>
          {days.map((d) => (
            <Link key={d.day} to={d.day === today?.day ? "/prompt" : `/prompt/${d.day}`} className={d.day === day ? "prompt-day on plain" : "prompt-day plain"}>
              <span className="prompt-day-date">{dayLabel(d.day, today?.day)}</span>
              <span className="prompt-day-text">{d.text}</span>
              <span className="muted tiny">{plural(d.answer_count, "answer")}{d.answered ? " · you answered" : ""}</span>
            </Link>
          ))}
        </div>
      </aside>
    </div>
  );
}
