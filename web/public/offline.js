// The page shown when Human can't be reached (see sw.js). It opens the app once it can be.
const again = () => location.reload();
document.getElementById("again").addEventListener("click", again);
window.addEventListener("online", again);

function describe() {
  if (!navigator.onLine) return;
  document.getElementById("title").textContent = "Can't reach Human";
  document.getElementById("text").textContent = "Your connection may be weak, or Human may be restarting. It opens by itself when it's back.";
}
describe();

// The phone can say it's online before anything gets through, so ask the site itself.
setInterval(() => {
  if (document.hidden) return;
  fetch("/healthz", { cache: "no-store" }).then((r) => r.ok && again(), () => {});
}, 5000);
