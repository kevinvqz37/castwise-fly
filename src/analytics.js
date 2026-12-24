// Lightweight first-party analytics — no third-party trackers.
// Everything goes through /api/track, which writes stats/{YYYY-MM-DD} counters, presence/{sessionId}
// heartbeats and the events/ feed with the Admin SDK. (Browsers used to write those collections
// directly, so anyone could fake the dashboard numbers; the Firestore rules now refuse that.)

let ON = false, SID = null, REF = "direct", LANG = "ja", beat = null;

function send(body) {
  if (!ON || !SID) return;
  const json = JSON.stringify({ ...body, sid: SID, ref: REF, lang: LANG });
  try {
    // keepalive lets the request finish while the page is closing
    fetch("/api/track", { method: "POST", headers: { "Content-Type": "application/json" }, body: json, keepalive: true })
      .catch(() => {});
  } catch { /* ignore */ }
}

// Referrer hostname, or "" — never throws. Safari's URL parser rejects strings
// Chrome accepts, and an uncaught throw here killed initAnalytics().
function refHost() {
  try {
    const r = document.referrer;
    if (!r) return "";
    const h = new URL(r).hostname.replace(/^www\./, "");
    if (!h || h === window.location.hostname) return "";
    return h.slice(0, 40);
  } catch { return ""; }
}

// `db` is no longer used (kept so callers don't change).
export function initAnalytics(db, lang = "ja") {
  if (ON) return;
  ON = true; LANG = lang;
  try {
    const q = new URLSearchParams(window.location.search).get("ref");
    if (q) localStorage.setItem("cw_ref", q.slice(0, 24).replace(/[^a-zA-Z0-9_-]/g, ""));
    REF = localStorage.getItem("cw_ref") || refHost() || "direct";
    SID = sessionStorage.getItem("cw_sid");
    if (!SID) {
      SID = (crypto.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/-/g, "");
      sessionStorage.setItem("cw_sid", SID);
      track("visit");                                   // one per browser session
      if (!localStorage.getItem("cw_seen")) { localStorage.setItem("cw_seen", "1"); track("new_user"); }
    }
  } catch { /* private mode */ }
  heartbeat();
  beat = setInterval(heartbeat, 45000);
  window.addEventListener("pagehide", () => { clearInterval(beat); send({ kind: "leave" }); });
}

function heartbeat() {
  if (document.visibilityState === "hidden") return;
  send({ kind: "beat" });
}

// Counts an event: the server bumps today's counter and adds a row to the live feed.
export function track(name) {
  send({ kind: "event", name });
}
