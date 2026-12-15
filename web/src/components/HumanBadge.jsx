import { BadgeCheck, Fingerprint } from "lucide-react";
import "../badges.css";

/** Every badge a person can show, in the order they appear. */
export const BADGES = {
  creator: { label: "Verified creator", about: "A creator, celebrity or public figure. Human checked it's really them." },
  brand: { label: "Verified brand", about: "The official account of a company or organization. Human checked it." },
  vouched: { label: "Vouched human", about: "Real people on Human vouch for this person." },
  human: { label: "Human", about: "Confirmed they're a person, not a bot." },
  beta: { label: "Beta", about: "Joined during the beta." },
};

/** The list of badges to show for a user, also for older responses that only carry `vouched`. */
export function badgesOf(user) {
  if (Array.isArray(user?.badges)) return user.badges.filter((b) => BADGES[b]);
  return user?.vouched ? ["vouched"] : [];
}

/** One badge mark. `pill` shows its name too, as on profiles. */
export function BadgeMark({ badge, size = 15, pill = false }) {
  const b = BADGES[badge];
  if (!b) return null;
  const mark =
    badge === "beta" ? (
      <span className="beta-tag" style={{ fontSize: Math.max(9, Math.round(size * 0.62)) }}>Beta</span>
    ) : badge === "human" ? (
      <Fingerprint size={size} strokeWidth={2} className="icon" aria-hidden />
    ) : (
      <BadgeCheck size={size} strokeWidth={2} fill="currentColor" className="icon" aria-hidden />
    );
  if (pill) {
    return (
      <span className={`badge-pill badge-${badge}`} title={b.about}>
        {badge !== "beta" && mark}
        {b.label}
      </span>
    );
  }
  return (
    <span className={`human-badge badge-${badge}`} title={`${b.label}: ${b.about}`} aria-label={b.label} role="img">
      {mark}
    </span>
  );
}

/**
 * The badges shown beside a name. Small spots (size under 13) skip the Beta tag so tight
 * rows stay readable; post headers show it. `beta={false}` leaves it out, as where it's spelled out nearby.
 */
export default function HumanBadge({ user, size = 15, beta = true }) {
  const list = badgesOf(user).filter((b) => b !== "beta" || (beta && size >= 13));
  if (!list.length) return null;
  return (
    <span className="badge-row">
      {list.map((b) => <BadgeMark key={b} badge={b} size={size} />)}
    </span>
  );
}
