// Words for moderators' decisions, shared by the admin pages and what people see themselves.

/** Admins and moderators. */
export const isTeam = (user) => user?.role === "admin" || user?.role === "moderator";

export const REASON_LABEL = {
  ai_generated: "AI-generated", spam: "Spam", scam: "Scam", nudity: "Nudity", hate: "Hate", violence: "Violence",
  harassment: "Harassment", false_information: "False info", self_harm: "Self-harm", other: "Other",
};

/** After "because of": what the person reads. */
export const REASON_TEXT = {
  ai_generated: "AI-generated content", spam: "spam", scam: "a scam or fraud", nudity: "nudity or sexual content",
  hate: "hate speech or symbols", violence: "violence or dangerous groups", harassment: "bullying or harassment",
  false_information: "false information", self_harm: "content about suicide or self-harm", other: "breaking the rules",
};

export const KIND_LABEL = { removal: "Removed", warning: "Warning", suspension: "Suspended", ban: "Banned" };

export const day = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
