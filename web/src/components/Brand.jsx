import { tr } from "../lib/tr";
/** The wordmark: "Human" in a soft serif with a hand-drawn ink underline. */
export default function Brand({ size = 28, as: Tag = "span", className = "" }) {
  return (
    <Tag className={`brand ${className}`} style={{ fontSize: size }}>
      {tr("Human")}
      <svg className="brand-stroke" viewBox="0 0 120 14" preserveAspectRatio="none" aria-hidden="true">
        <path d="M2 9.5C20 4.5 38 11 56 7.5s34-5 62-1.5" />
      </svg>
    </Tag>
  );
}
