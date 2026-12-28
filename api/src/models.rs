use chrono::{DateTime, Utc};
use serde::Serialize;
use uuid::Uuid;

/// The signed-in user's own account, including private fields.
#[derive(Serialize, sqlx::FromRow)]
pub struct Me {
    pub id: Uuid,
    pub username: String,
    pub display_name: String,
    pub bio: String,
    pub avatar_url: Option<String>,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub is_private: bool,
    pub role: String,
    pub has_password: bool,
    pub google_linked: bool,
    pub created_at: DateTime<Utc>,
    pub website: String,
    pub pronouns: String,
    pub dm_policy: String,
    pub comment_policy: String,
    /// New comments with one of these are hidden on their posts.
    pub hidden_words: Vec<String>,
    pub tag_policy: String,
    pub hide_like_counts: bool,
    pub notify_off: Vec<String>,
    pub notify_push_off: Vec<String>,
    pub notify_email_off: Vec<String>,
    pub email_digest: String,
    pub notify_paused_until: Option<DateTime<Utc>>,
    /// Whose activity pops up on a device: "everyone" or "following".
    pub notify_from: String,
    /// Quiet hours, in minutes since midnight on the clock of `quiet_zone`. None when they're off.
    pub quiet_from: Option<i16>,
    pub quiet_to: Option<i16>,
    pub quiet_zone: Option<String>,
    pub mention_policy: String,
    pub show_in_suggestions: bool,
    pub call_policy: String,
    pub gender: String,
    pub email_verified: bool,
    /// The language they chose, or "" to go by the device.
    pub language: String,
    /// What their device last asked for.
    pub device_language: String,
    /// Signing in takes a code from an authenticator app too (admins and moderators only).
    pub second_step: bool,
    /// Only the person themselves sees it.
    pub birth_date: Option<chrono::NaiveDate>,
    /// Where they live, as a two-letter code. Decides the minimum age. Private too.
    pub country: Option<String>,
    /// Some settings stay strict until they're 18 (see routes/birthday.rs).
    pub under_18: bool,
    /// The app asks for the birthday before anything else.
    pub needs_birthday: bool,
    /// Until when they can only read (see routes/decisions.rs).
    pub suspended_until: Option<DateTime<Utc>>,
    /// Moderators' decisions about them that they haven't looked at.
    pub new_decisions: i64,
}

pub const ME_COLUMNS: &str = "id, username::text AS username, display_name, bio, avatar_url, email::text AS email, phone, \
     is_private, role, (password_hash IS NOT NULL) AS has_password, (google_sub IS NOT NULL) AS google_linked, created_at, \
     website, pronouns, dm_policy, comment_policy, hidden_words, tag_policy, hide_like_counts, notify_off, gender, \
     notify_push_off, notify_email_off, email_digest, notify_paused_until, notify_from, quiet_from, quiet_to, quiet_zone, mention_policy, show_in_suggestions, call_policy, language, device_language, \
     (email_verified_at IS NOT NULL) AS email_verified, \
     EXISTS (SELECT 1 FROM second_steps WHERE user_id = users.id) AS second_step, \
     CASE WHEN suspended_until > now() THEN suspended_until END AS suspended_until, \
     (SELECT count(*) FROM decisions d WHERE d.user_id = users.id AND d.seen_at IS NULL) AS new_decisions, \
     birth_date, country, COALESCE(birth_date > current_date - interval '18 years', false) AS under_18, (birth_date IS NULL) AS needs_birthday";

/// A short user card for lists (followers, search results, requests).
#[derive(Serialize, Clone, sqlx::FromRow)]
pub struct UserSummary {
    pub id: Uuid,
    pub username: String,
    pub display_name: String,
    pub avatar_url: Option<String>,
    pub is_private: bool,
    /// Carries the "Vouched human" badge.
    #[sqlx(default)]
    pub vouched: bool,
    /// Badges to show beside the name, in order: "creator", "brand", "vouched", "human", "beta".
    #[sqlx(default)]
    pub badges: Vec<String>,
}

pub const SUMMARY_COLUMNS: &str =
    "u.id, u.username::text AS username, u.display_name, u.avatar_url, u.is_private, (u.vouched_at IS NOT NULL) AS vouched, user_badges(u) AS badges";

#[derive(Serialize)]
pub struct Profile {
    pub id: Uuid,
    pub username: String,
    pub display_name: String,
    pub bio: String,
    pub website: String,
    pub pronouns: String,
    pub avatar_url: Option<String>,
    pub is_private: bool,
    pub followers_count: i64,
    pub following_count: i64,
    pub posts_count: i64,
    /// "none", "pending" or "accepted": whether the viewer follows this user.
    pub follow_status: String,
    /// The viewer asked to be told when this person posts.
    pub notify_posts: bool,
    pub follows_you: bool,
    pub is_me: bool,
    /// False when the account is private and the viewer is not an accepted follower,
    /// or when the viewer has blocked this account.
    pub can_view: bool,
    /// The viewer has blocked this account.
    pub blocked: bool,
    /// The viewer has muted this account.
    pub muted: bool,
    pub vouched: bool,
    /// Badges to show, as in UserSummary.
    pub badges: Vec<String>,
    /// How many people vouch for this account.
    pub vouch_count: i64,
    pub vouched_by_me: bool,
    /// The viewer is a vouched member (or admin), so their vouch counts.
    pub can_vouch: bool,
    /// People who met this account in person (swapped a code face to face).
    pub met_count: i64,
    /// The viewer has met this person.
    pub met_by_me: bool,
}

#[derive(Serialize)]
pub struct AuthResponse {
    pub token: String,
    pub user: Me,
    pub is_new: bool,
    /// Dev mode without an email provider: the verification link, so the app can show it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dev_email_link: Option<String>,
    /// For a browser an admin hasn't used before. Moved into a cookie (see web_session.rs).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_token: Option<String>,
}
