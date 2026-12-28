import { useEffect, useState } from "react";
import { useAuth } from "../lib/auth";
import { CHANGED, dropUnfinished, loadUnfinished, wordsOf } from "../lib/unfinished";
import { tr } from "../lib/tr";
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
  const discard = async () => (await ask(tr("Discard this post?"), { body: tr("What you added will be lost."), confirm: tr("Discard"), cancel: tr("Keep it"), danger: true })) && dropUnfinished();
  const n = post.files.length;
  const words = wordsOf(post);
  const said = n
    ? tr("You have an unfinished post with {what}.", { what: n > 1 ? tr("{n} files", { n }) : post.files[0].isVideo ? tr("a video") : tr("a photo") })
    : tr("You have an unfinished post: “{words}”", { words: words.length > 40 ? `${words.slice(0, 39).trimEnd()}…` : words });
  return (
    <div className="announce-bar unfinished-bar" role="status">
      <span>{said}</span>{" "}
      <button type="button" className="link" onClick={() => { setOpened(post); setOpen(true); }}>{tr("Carry on")}</button>
      <button type="button" aria-label={tr("Discard the unfinished post")} onClick={discard}>×</button>
    </div>
  );
}
