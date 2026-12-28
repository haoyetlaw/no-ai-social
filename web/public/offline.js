// The page shown when Human can't be reached (see sw.js). It opens the app once it can be.
const again = () => location.reload();
document.getElementById("again").addEventListener("click", again);
window.addEventListener("online", again);

// The app's own files can't load now, so the words are here too. The language is picked as in lib/tr.js.
const WORDS = {
  en: {
    title: "You're offline",
    text: "Human needs a connection. It opens by itself when you're back online.",
    away: "Can't reach Human",
    why: "Your connection may be weak, or Human may be restarting. It opens by itself when it's back.",
    again: "Try again",
  },
  ms: {
    title: "Anda di luar talian",
    text: "Human memerlukan sambungan. Ia terbuka sendiri apabila anda kembali dalam talian.",
    away: "Tidak dapat menghubungi Human",
    why: "Sambungan anda mungkin lemah, atau Human mungkin sedang dimulakan semula. Ia terbuka sendiri apabila ia kembali.",
    again: "Cuba lagi",
  },
  id: {
    title: "Anda sedang offline",
    text: "Human membutuhkan koneksi. Human terbuka sendiri saat Anda kembali online.",
    away: "Tidak bisa menghubungi Human",
    why: "Koneksi Anda mungkin lemah, atau Human mungkin sedang dimulai ulang. Human terbuka sendiri setelah kembali.",
    again: "Coba lagi",
  },
  zh: {
    title: "你已离线",
    text: "Human 需要网络连接。恢复联网后会自动打开。",
    away: "无法连接 Human",
    why: "你的网络可能较弱，或 Human 正在重新启动。恢复后会自动打开。",
    again: "重试",
  },
};

function pickedLanguage() {
  let chosen = null;
  try {
    chosen = localStorage.getItem("human:language");
  } catch {
    // private mode
  }
  return [chosen, ...navigator.languages.map((l) => l.toLowerCase().split("-")[0])].find((l) => Object.hasOwn(WORDS, l)) || "en";
}

function describe() {
  const language = pickedLanguage();
  const words = WORDS[language];
  document.documentElement.lang = language;
  document.getElementById("title").textContent = navigator.onLine ? words.away : words.title;
  document.getElementById("text").textContent = navigator.onLine ? words.why : words.text;
  document.getElementById("again").textContent = words.again;
}
describe();

// The phone can say it's online before anything gets through, so ask the site itself.
setInterval(() => {
  if (document.hidden) return;
  fetch("/healthz", { cache: "no-store" }).then((r) => r.ok && again(), () => {});
}, 5000);
