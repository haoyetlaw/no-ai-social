import Icon from "./Icon";

/** The "Vouched human" seal shown beside a name. */
export default function HumanBadge({ user, size = 15 }) {
  if (!user?.vouched) return null;
  return (
    <span className="human-badge" title="Vouched human: real people on Human vouch for this person" aria-label="Vouched human">
      <Icon name="seal" size={size} stroke={2} />
    </span>
  );
}
