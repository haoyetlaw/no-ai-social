import { useEffect, useState } from "react";
import { useAuth } from "../lib/auth";
import { CHANGED, dropUnfinished, loadUnfinished } from "../lib/unfinished";
import CreateWindow from "./CreateWindow";
import { ask } from "./Dialogs";

/** "You were making a post": offers what was left when the app closed halfway. */
export default function UnfinishedPost() {
  const { user } = useAuth();
  const me = user?.id;
  const [post, setPost] = useState(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!me) return;
    let live = true;
    const look = () => loadUnfinished(me).then((p) => live && setPost(p)).catch(() => {});
    look();
    window.addEventListener(CHANGED, look);
    return () => {
      live = false;
      window.removeEventListener(CHANGED, look);
    };
  }, [me]);

  // The composer keeps the post itself from here on, so `post` turns empty while it's open.
  const [opened, setOpened] = useState(null);
  if (open) return <CreateWindow initialType={opened.type} unfinished={opened} onClose={() => setOpen(false)} />;
  if (!post) return null;
  const discard = async () => (await ask("Discard this post?", { body: "What you added will be lost.", confirm: "Discard", cancel: "Keep it", danger: true })) && dropUnfinished();
  const n = post.files.length;
  const what = n > 1 ? `${n} files` : post.files[0].isVideo ? "a video" : "a photo";
  return (
    <div className="announce-bar unfinished-bar" role="status">
      <span>You have an unfinished post with {what}.</span>{" "}
      <button type="button" className="link" onClick={() => { setOpened(post); setOpen(true); }}>Carry on</button>
      <button type="button" aria-label="Discard the unfinished post" onClick={discard}>×</button>
    </div>
  );
}
