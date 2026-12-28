/**
 * Whether a key press belongs to the keyboard for Chinese, Japanese and the like: Enter picks the
 * word being written there, and Esc drops it. Safari only says so with the old key code.
 */
export const composing = (e) => (e.nativeEvent || e).isComposing || e.keyCode === 229;

/** Enter, meant for the app. */
export const isEnter = (e) => e.key === "Enter" && !composing(e);
