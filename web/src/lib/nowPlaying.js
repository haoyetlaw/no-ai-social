import { useEffect, useRef } from "react";

const session = navigator.mediaSession;
const set = (action, fn) => {
  try {
    session.setActionHandler(action, fn);
  } catch {
    /* this browser doesn't have that button */
  }
};

/**
 * Tells the phone or computer what's playing, so its lock screen, headphones and keyboard can show and
 * control it. `actions` are named as in navigator.mediaSession; one that's null has no button.
 */
export function useNowPlaying({ on, title, artist, picture, actions }) {
  const latest = useRef(actions);
  useEffect(() => {
    latest.current = actions;
  });
  const names = Object.keys(actions).filter((k) => actions[k]).join(" ");
  useEffect(() => {
    if (!session || !on || !window.MediaMetadata) return;
    session.metadata = new MediaMetadata({ title, artist, artwork: picture ? [{ src: new URL(picture, location.href).href }] : [] });
    const list = names.split(" ");
    list.forEach((k) => set(k, (e) => latest.current[k]?.(e)));
    return () => {
      list.forEach((k) => set(k, null));
      session.metadata = null;
    };
  }, [on, title, artist, picture, names]);
}

/** Where it is, for the bar on the lock screen. Call it when it starts, jumps or changes speed. */
export function tellPosition(el) {
  if (!session?.setPositionState || !isFinite(el.duration) || !el.duration) return;
  try {
    session.setPositionState({ duration: el.duration, position: Math.min(el.currentTime, el.duration), playbackRate: el.playbackRate || 1 });
  } catch {
    /* between two videos */
  }
}
