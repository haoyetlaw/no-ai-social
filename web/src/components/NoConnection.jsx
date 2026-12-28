import { useEffect, useState } from "react";
import { tr } from "../lib/tr";
import Icon from "./Icon";

/** Says that the phone has no connection, once it's more than a hiccup between two towers. */
export default function NoConnection() {
  const [off, setOff] = useState(false);
  useEffect(() => {
    let t;
    const look = () => {
      clearTimeout(t);
      if (navigator.onLine) setOff(false);
      else t = setTimeout(setOff, 2000, true);
    };
    look();
    window.addEventListener("online", look);
    window.addEventListener("offline", look);
    return () => {
      clearTimeout(t);
      window.removeEventListener("online", look);
      window.removeEventListener("offline", look);
    };
  }, []);
  // Always there, so a screen reader notices when words appear in it.
  return <div className="no-connection" role="status">{off && <span><Icon name="noSignal" size={15} /> {tr("No connection")}</span>}</div>;
}
