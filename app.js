// Daily Reflections PWA. Everything under data/ and audio/ is AES-256-GCM encrypted:
// [12-byte nonce][ciphertext + 16-byte tag]. The key arrives once via the URL fragment (#k=...),
// which browsers never send to the server, and is kept as a non-extractable CryptoKey in IndexedDB.

const $ = (id) => document.getElementById(id);
const audio = $("audio");
let key = null;
let index = null;
let queue = [];          // episodes of the day currently playing
let current = null;      // episode object
let objectUrl = null;

// ---------- key storage (IndexedDB) ----------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("daily-reflections", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbGet(k) {
  const db = await idb();
  return new Promise((res, rej) => {
    const r = db.transaction("kv").objectStore("kv").get(k);
    r.onsuccess = () => res(r.result ?? null);
    r.onerror = () => rej(r.error);
  });
}
async function idbSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put(v, k);
    tx.oncomplete = res;
    tx.onerror = () => rej(tx.error);
  });
}

function b64urlToBytes(s) {
  s = s.trim().replace(/-/g, "+").replace(/_/g, "/");
  s += "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function importKey(text) {
  const raw = b64urlToBytes(text);
  if (raw.length !== 32) throw new Error("The key must be 32 bytes (43 characters).");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
}

async function decrypt(buf, k = key) {
  const bytes = new Uint8Array(buf);
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, k, bytes.slice(12));
}

// ---------- data ----------
async function fetchIndex(k = key) {
  const r = await fetch("data/index.enc", { cache: "no-cache" });
  if (!r.ok) throw new Error(`Could not load the episode list (HTTP ${r.status}).`);
  const plain = await decrypt(await r.arrayBuffer(), k);
  return JSON.parse(new TextDecoder().decode(plain));
}

const fmt = (s) => {
  s = Math.max(0, Math.round(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const isDone = (ep) => localStorage.getItem("done:" + ep.audio) === "1";
const dayLabel = (iso) =>
  new Date(iso + "T12:00:00").toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });

// ---------- rendering ----------
function renderEpisode(ep, day) {
  const el = document.createElement("article");
  el.className = "ep" + (isDone(ep) ? " done" : "") + (current?.audio === ep.audio ? " playing" : "");
  el.dataset.audio = ep.audio;

  const head = document.createElement("button");
  head.className = "ep-head";
  head.setAttribute("aria-expanded", "false");
  head.innerHTML = `<span class="ep-num"></span><span class="ep-main"><span class="ep-title"></span><span class="ep-meta"></span></span>`;
  head.querySelector(".ep-num").textContent = ep.number;
  head.querySelector(".ep-title").textContent = ep.title;
  head.querySelector(".ep-meta").textContent = `${ep.category} · ${fmt(ep.durationSeconds)}${isDone(ep) ? " · listened" : ""}`;

  const body = document.createElement("div");
  body.className = "ep-body";
  body.hidden = true;
  const action = document.createElement("p");
  action.className = "ep-action";
  action.textContent = "5-minute action: " + ep.action;
  const playBtn = document.createElement("button");
  playBtn.className = "primary";
  playBtn.textContent = "Play";
  playBtn.onclick = () => play(ep, day.episodes);
  const doneBtn = document.createElement("button");
  doneBtn.textContent = isDone(ep) ? "Mark unlistened" : "Mark listened";
  doneBtn.onclick = () => {
    localStorage.setItem("done:" + ep.audio, isDone(ep) ? "0" : "1");
    render();
  };
  const script = document.createElement("details");
  script.innerHTML = "<summary>Transcript</summary>";
  const text = document.createElement("p");
  text.className = "ep-script";
  text.textContent = ep.script;
  script.append(text);
  body.append(action, playBtn, doneBtn, script);

  head.onclick = () => {
    body.hidden = !body.hidden;
    head.setAttribute("aria-expanded", String(!body.hidden));
  };
  el.append(head, body);
  return el;
}

function render() {
  const today = $("today");
  const earlier = $("earlier-list");
  today.replaceChildren();
  earlier.replaceChildren();

  const status = $("status");
  status.hidden = index.status === "ok";
  status.textContent = index.status === "ok" ? "" : `The last run failed: ${index.message}`;

  const [latest, ...older] = index.days;
  const generated = new Date(index.generatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  $("subtitle").textContent = latest ? `${dayLabel(latest.date)} · updated ${generated}` : `No episodes yet · updated ${generated}`;

  if (latest) {
    const left = latest.episodes.filter((e) => !isDone(e)).length;
    const h = document.createElement("h2");
    h.textContent = left === 0 ? "All done for today" : `${left} of ${latest.episodes.length} left`;
    today.append(h, ...latest.episodes.map((e) => renderEpisode(e, latest)));
  }
  $("earlier").hidden = older.length === 0;
  for (const day of older) {
    const h = document.createElement("h2");
    h.textContent = dayLabel(day.date);
    earlier.append(h, ...day.episodes.map((e) => renderEpisode(e, day)));
  }
}

// ---------- playback ----------
async function play(ep, dayEpisodes) {
  saveProgress();
  current = ep;
  queue = dayEpisodes;
  $("player").hidden = false;
  $("now-title").textContent = ep.title;
  $("play").textContent = "Loading…";
  render();

  try {
    const r = await fetch(ep.audio);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const mp3 = await decrypt(await r.arrayBuffer());
    if (current !== ep) return; // user picked another episode meanwhile
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(new Blob([mp3], { type: "audio/mpeg" }));
    audio.src = objectUrl;
    const pos = Number(localStorage.getItem("pos:" + ep.audio) || 0);
    if (pos > 0 && pos < (ep.durationSeconds || Infinity) - 5) audio.currentTime = pos;
    await audio.play();
  } catch (e) {
    $("play").textContent = "Play";
    $("now-title").textContent = `Could not play: ${e.message}`;
    return;
  }

  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: ep.title,
      artist: "Daily Reflections",
      album: ep.category,
      artwork: [{ src: "icon-512.png", sizes: "512x512", type: "image/png" }],
    });
  }
}

function nextEpisode() {
  if (!current) return null;
  const i = queue.findIndex((e) => e.audio === current.audio);
  return queue.slice(i + 1).find((e) => !isDone(e)) ?? null;
}
function prevEpisode() {
  const i = queue.findIndex((e) => e.audio === current?.audio);
  return i > 0 ? queue[i - 1] : null;
}

function saveProgress() {
  if (current && audio.currentTime > 0) localStorage.setItem("pos:" + current.audio, String(audio.currentTime));
}

function seekBy(d) {
  audio.currentTime = Math.min(Math.max(0, audio.currentTime + d), audio.duration || 0);
}

function wirePlayer() {
  $("play").onclick = () => (audio.paused ? audio.play() : audio.pause());
  $("back").onclick = () => seekBy(-15);
  $("fwd").onclick = () => seekBy(30);
  $("next").onclick = () => {
    const n = nextEpisode();
    if (n) play(n, queue);
  };
  $("seek").oninput = (e) => {
    if (audio.duration) audio.currentTime = (e.target.value / 100) * audio.duration;
  };
  audio.onplay = () => ($("play").textContent = "Pause");
  audio.onpause = () => {
    $("play").textContent = "Play";
    saveProgress();
  };
  let lastSave = 0;
  audio.ontimeupdate = () => {
    const d = audio.duration || 0;
    $("now-time").textContent = `${fmt(audio.currentTime)} / ${fmt(d)}`;
    if (d) $("seek").value = (audio.currentTime / d) * 100;
    if (Date.now() - lastSave > 5000) {
      saveProgress();
      lastSave = Date.now();
    }
    if ("mediaSession" in navigator && d && navigator.mediaSession.setPositionState) {
      navigator.mediaSession.setPositionState({ duration: d, position: Math.min(audio.currentTime, d), playbackRate: audio.playbackRate });
    }
  };
  audio.onended = () => {
    localStorage.setItem("done:" + current.audio, "1");
    localStorage.removeItem("pos:" + current.audio);
    const n = nextEpisode();
    if (n) play(n, queue);
    else {
      $("play").textContent = "Play";
      render();
    }
  };

  if ("mediaSession" in navigator) {
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => audio.play());
    ms.setActionHandler("pause", () => audio.pause());
    ms.setActionHandler("seekbackward", () => seekBy(-15));
    ms.setActionHandler("seekforward", () => seekBy(30));
    ms.setActionHandler("nexttrack", () => $("next").click());
    ms.setActionHandler("previoustrack", () => {
      const p = prevEpisode();
      if (audio.currentTime > 5 || !p) audio.currentTime = 0;
      else play(p, queue);
    });
    try {
      ms.setActionHandler("seekto", (d) => (audio.currentTime = d.seekTime));
    } catch { /* not supported */ }
  }
  window.addEventListener("pagehide", saveProgress);
}

// Cache today's audio for offline listening (the service worker stores the encrypted files).
async function prefetchToday() {
  const latest = index.days[0];
  if (!latest) return;
  for (const ep of latest.episodes) {
    if (isDone(ep)) continue;
    try { await fetch(ep.audio); } catch { return; } // offline: stop quietly, playback will retry
  }
}

// ---------- startup ----------
async function unlockWith(text) {
  const k = await importKey(text);
  index = await fetchIndex(k); // throws if the key is wrong
  key = k;
  await idbSet("key", k);
}

async function start() {
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  wirePlayer();

  const m = location.hash.match(/k=([A-Za-z0-9_-]{43})/);
  if (m) {
    history.replaceState(null, "", location.pathname); // drop the key from the address bar and history
    try { await unlockWith(m[1]); } catch (e) { showUnlock("That unlock link did not work: " + e.message); return; }
  } else {
    key = await idbGet("key");
    if (!key) { showUnlock(); return; }
    try { index = await fetchIndex(); }
    catch (e) {
      if (e.name === "OperationError") { showUnlock("The saved key no longer matches. Open a new unlock link."); return; }
      $("subtitle").textContent = e.message;
      return;
    }
  }
  render();
  prefetchToday();
}

function showUnlock(error) {
  $("unlock").hidden = false;
  $("subtitle").textContent = "Locked";
  const err = $("unlock-error");
  err.hidden = !error;
  err.textContent = error || "";
  $("unlock-form").onsubmit = async (ev) => {
    ev.preventDefault();
    try {
      await unlockWith($("key-input").value);
      $("unlock").hidden = true;
      render();
      prefetchToday();
    } catch (e) {
      err.hidden = false;
      err.textContent = e.name === "OperationError" ? "Wrong key." : e.message;
    }
  };
}

start();
