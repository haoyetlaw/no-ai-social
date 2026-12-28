import { Fingerprint, SealCheck } from "@phosphor-icons/react";
import { tr } from "../lib/tr";

/** Every badge a person can show, in the order they appear. */
export const BADGES = {
  creator: { label: tr("Verified creator"), about: tr("A creator, celebrity or public figure. Human checked it's really them.") },
  brand: { label: tr("Verified brand"), about: tr("The official account of a company or organization. Human checked it.") },
  vouched: { label: tr("Vouched human"), about: tr("Vouched members, or our team, say this is a real person.") },
  human: { label: tr("Says they're human"), about: tr("They said so themselves. Nobody has checked it.") },
  beta: { label: tr("Beta"), about: tr("Joined during the beta.") },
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
      <span className="beta-tag" style={{ fontSize: Math.max(9, Math.round(size * 0.62)) }}>{tr("Beta")}</span>
    ) : badge === "human" ? (
      <Fingerprint size={size} weight="bold" className="icon" aria-hidden />
    ) : (
      <SealCheck size={size} weight="fill" className="icon" aria-hidden />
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
 * The badges shown beside a name: the ones that someone else stands behind. Beta only says when they
 * joined and "Says they're human" is their own word, so those are left to their profile.
 */
export default function HumanBadge({ user, size = 15 }) {
  const list = badgesOf(user).filter((b) => b !== "beta" && b !== "human");
  if (!list.length) return null;
  return (
    <span className="badge-row">
      {list.map((b) => <BadgeMark key={b} badge={b} size={size} />)}
    </span>
  );
}
