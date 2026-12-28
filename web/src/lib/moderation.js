// Words for moderators' decisions, shared by the admin pages and what people see themselves.
import { locale, tr } from "./tr";

/** Admins and moderators. */
export const isTeam = (user) => user?.role === "admin" || user?.role === "moderator";

export const REASON_LABEL = {
  ai_generated: tr("AI-generated"), spam: tr("Spam"), scam: tr("Scam"), nudity: tr("Nudity"), hate: tr("Hate"), violence: tr("Violence"),
  harassment: tr("Harassment"), false_information: tr("False info"), self_harm: tr("Self-harm"), minor_safety: tr("Harm to under-18s"), other: tr("Other"),
};

/** After "because of": what the person reads. */
export const REASON_TEXT = {
  ai_generated: tr("AI-generated content"), spam: tr("spam"), scam: tr("a scam or fraud"), nudity: tr("nudity or sexual content"),
  hate: tr("hate speech or symbols"), violence: tr("violence or dangerous groups"), harassment: tr("bullying or harassment"),
  false_information: tr("false information"), self_harm: tr("content about suicide or self-harm"), minor_safety: tr("harm to a child or teenager"), other: tr("breaking the rules"),
};

export const KIND_LABEL = { removal: tr("Removed"), adults_only: tr("Adults only"), warning: tr("Warning"), suspension: tr("Suspended"), ban: tr("Banned") };

export const day = (iso) => new Date(iso).toLocaleDateString(locale, { day: "numeric", month: "long", year: "numeric" });
