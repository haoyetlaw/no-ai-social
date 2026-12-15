export default function Avatar({ user, size = 40 }) {
  const letter = (user?.display_name || user?.username || "?").charAt(0).toUpperCase();
  const style = { width: size, height: size, fontSize: size * 0.42 };
  if (user?.avatar_url) {
    return <img className="avatar" src={user.avatar_url} alt="" style={style} referrerPolicy="no-referrer" />;
  }
  return (
    <span className="avatar avatar-fallback" style={style} aria-hidden>
      {letter}
    </span>
  );
}
