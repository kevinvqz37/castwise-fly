// First-party analytics, counted on the server.
//   POST { kind: "event", name, sid, ref, lang }  → bumps stats/{JST day}.{name} (+ refs for visits), adds an events row
//   POST { kind: "beat",  sid, ref, lang }        → presence/{sid} heartbeat ("live now" on the owner dashboard)
//   POST { kind: "leave", sid }                   → removes presence/{sid}
// Browsers used to write stats/, events/ and presence/ directly, so anyone could inflate or wipe
// the dashboard numbers. Firestore now refuses those writes; only this endpoint (Admin SDK) makes them.
// Guards: known event names only, per-IP rate limits (Upstash, same as /api/claude), and one
// "visit" / "new_user" per session id per day.
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const EVENTS = new Set(["visit", "new_user", "ai_use", "catch_logged", "catch_species_fixed", "pro_click", "card_shared"]);
const ONCE_PER_SESSION = new Set(["visit", "new_user"]);
const LANGS = new Set(["ja", "en", "es"]);

const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const clean = (v, n) => String(v || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, n);

function db() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return null;
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  return getFirestore();
}

// Upstash limiters, created on first use. Without Upstash configured the endpoint still works
// (fails open) — these numbers are only for the owner dashboard.
let redis = null, limiters = null;
async function upstash() {
  if (!process.env.UPSTASH_REDIS_REST_URL) return null;
  if (!limiters) {
    const [{ Ratelimit }, { Redis }] = await Promise.all([import("@upstash/ratelimit"), import("@upstash/redis")]);
    redis = Redis.fromEnv();
    limiters = {
      event: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(30, "600 s"), prefix: "rl:track:event" }),
      beat: new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(60, "600 s"), prefix: "rl:track:beat" }),
    };
  }
  return { redis, limiters };
}

async function allowed(kind, ip) {
  try {
    const u = await upstash();
    if (!u) return true;
    return (await u.limiters[kind === "event" ? "event" : "beat"].limit(ip)).success;
  } catch { return true; }
}

// true the first time this session sends this event today
async function firstInSession(name, sid) {
  try {
    const u = await upstash();
    if (!u) return true;
    return (await u.redis.set(`trk:${name}:${sid}:${jstDay()}`, 1, { nx: true, ex: 172800 })) === "OK";
  } catch { return true; }
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  let b;
  try { b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {}; } catch { return res.status(400).end(); }

  const sid = clean(b.sid, 40);
  if (sid.length < 8) return res.status(400).json({ error: "bad sid" });
  const kind = ["event", "beat", "leave"].includes(b.kind) ? b.kind : null;
  if (!kind) return res.status(400).json({ error: "bad kind" });
  const ip = String(req.headers["x-real-ip"] || String(req.headers["x-forwarded-for"] || "").split(",")[0] || "unknown").trim();
  if (!(await allowed(kind, ip))) return res.status(429).end();

  const fs = db();
  if (!fs) return res.status(503).end();
  const ref = clean(b.ref, 40) || "direct";
  const lang = LANGS.has(b.lang) ? b.lang : "ja";

  try {
    if (kind === "leave") {
      await fs.collection("presence").doc(sid).delete();
    } else if (kind === "beat") {
      await fs.collection("presence").doc(sid).set({ lastSeen: Date.now(), ref, lang, at: FieldValue.serverTimestamp() });
    } else {
      const name = String(b.name || "");
      if (!EVENTS.has(name)) return res.status(400).json({ error: "unknown event" });
      if (ONCE_PER_SESSION.has(name) && !(await firstInSession(name, sid))) return res.status(204).end();
      const day = jstDay();
      const payload = { [name]: FieldValue.increment(1), day, updatedAt: FieldValue.serverTimestamp() };
      if (name === "visit") payload.refs = { [ref]: FieldValue.increment(1) };
      await Promise.all([
        fs.collection("stats").doc(day).set(payload, { merge: true }),
        fs.collection("events").add({ name, ref, lang, t: Date.now() }),
      ]);
    }
    return res.status(204).end();
  } catch (e) {
    console.warn("track:", e?.message);
    return res.status(500).end();
  }
}
