import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../lib/api";
import { useOnScreen, usePaged } from "../lib/hooks";
import { locale, tr, trn } from "../lib/tr";
import CreateWindow from "../components/CreateWindow";
import Icon from "../components/Icon";
import PostCard from "../components/PostCard";
import { PromptCard, usePrompt } from "../components/HumanSignals";
import { FeedSkeleton } from "../components/Skeleton";

const dayLabel = (day, today) => {
  if (day === today) return tr("Today");
  const d = new Date(`${day}T12:00:00Z`);
  return d.toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" });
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
              <span className="prompt-kicker"><Icon name="sun" size={14} /> {tr("{day}'s prompt", { day: dayLabel(head.day, today?.day) })}</span>
            </div>
            <h2 className="prompt-text">{head.text}</h2>
            <div className="muted small">{trn(head.answer_count, "{n} answer", "{n} answers")}</div>
          </section>
        )}
        {head?.locked && (
          <div className="prompt-locked card center stack">
            <Icon name="lock" size={30} />
            <h2>{head.answer_count ? tr("Answer to unlock") : tr("Be the first to answer")}</h2>
            <p className="muted">
              {head.answer_count
                ? trn(head.answer_count, "One person has answered today. Answer too and you'll see what everyone made, untouched by anyone else's.", "{n} people have answered today. Answer too and you'll see what everyone made, untouched by anyone else's.")
                : tr("Nobody has answered yet. Yours will be the first thing people see.")}
            </p>
          </div>
        )}
        {!head?.locked && answers.items.map((p) => <PostCard key={p.id} post={p} onDeleted={() => { answers.reload(); return answers.reload; }} />)}
        {!head?.locked && !answers.loading && head && answers.items.length === 0 && (
          <p className="muted center">{isToday ? tr("No answers yet.") : tr("No answers that day.")}</p>
        )}
        {answers.loading && <FeedSkeleton count={1} />}
        <div ref={sentinel} />
        {creating && <CreateWindow initialType={creating} prompt={today} onClose={() => setCreating(null)} />}
      </div>
      <aside className="home-rail prompt-rail">
        <div className="rail-card">
          <div className="section-label">{tr("Past prompts")}</div>
          {days.map((d) => (
            <Link key={d.day} to={d.day === today?.day ? "/prompt" : `/prompt/${d.day}`} className={d.day === day ? "prompt-day on plain" : "prompt-day plain"}>
              <span className="prompt-day-date">{dayLabel(d.day, today?.day)}</span>
              <span className="prompt-day-text">{d.text}</span>
              <span className="muted tiny">{trn(d.answer_count, "{n} answer", "{n} answers")}{d.answered ? ` · ${tr("you answered")}` : ""}</span>
            </Link>
          ))}
        </div>
      </aside>
    </div>
  );
}
