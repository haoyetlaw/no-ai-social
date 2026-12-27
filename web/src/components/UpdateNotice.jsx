import { useEffect, useState } from "react";
import { DOWNLOAD_URL, updateAvailable } from "../lib/native";
import { tr } from "../lib/tr";

const LATER = "human.updateLater";
const DAYS = 3;

/**
 * "There's a new version of the app". The Android app is installed by hand, so nothing else
 * would ever tell people. Website changes don't need it: they're in the app right away.
 */
export default function UpdateNotice() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (Date.now() - Number(localStorage.getItem(LATER) || 0) < DAYS * 86400000) return;
    updateAvailable().then(setShow);
  }, []);
  if (!show) return null;
  const later = () => {
    localStorage.setItem(LATER, Date.now());
    setShow(false);
  };
  return (
    <div className="announce-bar update-bar" role="status">
      <span>{tr("There's a new version of the Human app.")}</span>{" "}
      <a href={DOWNLOAD_URL} target="_blank" rel="noreferrer">{tr("Update")}</a>
      <button type="button" aria-label={tr("Later")} onClick={later}>×</button>
    </div>
  );
}
