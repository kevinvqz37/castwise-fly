// api/claude.js — Anthropic proxy with IP rate limiting via Upstash Redis.
//
// SETUP (one time):
// 1. Create a free Upstash Redis DB at https://upstash.com
// 2. In Vercel project → Settings → Environment Variables, add:
//      UPSTASH_REDIS_REST_URL
//      UPSTASH_REDIS_REST_TOKEN
//      ANTHROPIC_API_KEY   (if not already set)
// 3. npm i @upstash/redis @upstash/ratelimit
// 4. Deploy.
//
// Limit: 15 requests / minute / IP. Adjust below.

import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";

// Daily AI request caps per account (server-side; the app shows 5 uses/day for free users)
const FREE_DAILY = Number(process.env.AI_FREE_DAILY || 10);
const PRO_DAILY = Number(process.env.AI_PRO_DAILY || 200);
const redis = Redis.fromEnv();

function admin() {
  if (!process.env.FIREBASE_SERVICE_ACCOUNT) return null;
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  return { auth: getAuth(), db: getFirestore() };
}

const ratelimit = new Ratelimit({
  redis,
  limiter: Ratelimit.slidingWindow(15, "60 s"),
  analytics: false,
});

export const config = { maxDuration: 60 }; // photo ID can take longer than the 10s some plans default to

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // Only allow calls from our own site (blocks people using the key from elsewhere)
  const origin = req.headers.origin || req.headers.referer || "";
  const allowed = ["https://castwise-fly.vercel.app", "http://localhost:5173", ...(process.env.ALLOWED_ORIGINS || "").split(",").filter(Boolean)];
  // Compare exact origins — a prefix check would let "castwise-fly.vercel.app.evil.com" through.
  let o = "";
  try { o = origin ? new URL(origin).origin : ""; } catch { o = "bad"; }
  if (o && !allowed.includes(o) && !/^https:\/\/castwise-fly-[a-z0-9-]+\.vercel\.app$/.test(o)) {
    return res.status(403).json({ error: "Forbidden origin" });
  }

  // Identify caller by IP (Vercel forwards real IP here)
  const ip =
    (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    req.socket?.remoteAddress ||
    "unknown";

  try {
    const { success, remaining } = await ratelimit.limit(ip);
    if (!success) {
      return res.status(429).json({
        error: "Rate limit exceeded. Please wait a moment and try again.",
      });
    }
    res.setHeader("X-RateLimit-Remaining", String(remaining));
  } catch (e) {
    // If Redis is unreachable, fail open but log — don't block real users
    console.warn("Rate limit check failed:", e?.message);
  }

  // Per-account daily quota (requires Firebase login)
  const fb = admin();
  if (fb) {
    const token = (req.headers.authorization || "").replace(/^Bearer /, "");
    if (!token) return res.status(401).json({ error: "Login required for AI features." });
    let uid;
    try { uid = (await fb.auth.verifyIdToken(token)).uid; }
    catch { return res.status(401).json({ error: "Session expired. Please log in again." }); }
    try {
      // pros/{uid} is written only by the Stripe webhook (same check the Firestore rules use)
      const isPro = (await fb.db.collection("pros").doc(uid).get()).exists;
      const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // JST day
      const key = `ai:${uid}:${day}`;
      const used = await redis.incr(key);
      if (used === 1) await redis.expire(key, 172800);
      const cap = isPro ? PRO_DAILY : FREE_DAILY;
      if (used > cap) {
        return res.status(429).json({ error: isPro ? "Daily AI limit reached." : "本日の無料AI回数を使い切りました。PROで無制限に。 / Daily free AI limit reached — upgrade to PRO." });
      }
    } catch (e) {
      console.warn("Quota check failed:", e?.message); // fail open on infra errors
    }
  }

  // Never forward the raw client body — pin model and cap tokens so the key can't be abused
  const body = req.body || {};
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 20) {
    return res.status(400).json({ error: "Invalid request" });
  }
  if (JSON.stringify(body.messages).length > 6_000_000) {
    return res.status(413).json({ error: "Request too large" });
  }
  // Photo requests (fish ID) need a stronger vision model than the fast text default:
  // Haiku confuses look-alike species (ウグイ/ニゴイ, ヤマメ/バス). Text stays on Haiku.
  const hasImage = body.messages.some(m => Array.isArray(m.content) && m.content.some(c => c?.type === "image"));
  const model = hasImage ? (process.env.CLAUDE_VISION_MODEL || "claude-sonnet-5-6") : (process.env.CLAUDE_MODEL || "claude-haiku-4-5");
  // Claude 5.x models think before answering, and thinking counts toward max_tokens:
  // keep it light and give it room on top of the answer the app asked for.
  const thinks = /^claude-(sonnet|opus|haiku|fable)-5/.test(model);
  const answerTokens = Math.min(Number(body.max_tokens) || 800, 1500);
  const safeBody = {
    model,
    max_tokens: thinks ? answerTokens + 4000 : answerTokens,
    ...(thinks ? { output_config: { effort: "low" } } : {}),
    messages: body.messages,
    ...(typeof body.system === "string" ? { system: body.system.slice(0, 4000) } : {}),
  };

  try {
    const anthropicRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(safeBody),
    });

    const data = await anthropicRes.json();
    // Without this a retired model or bad key only shows up as "could not identify" in the app.
    if (!anthropicRes.ok) console.error("Anthropic error", anthropicRes.status, model, JSON.stringify(data).slice(0, 300));
    else if (data.stop_reason === "refusal" || data.stop_reason === "max_tokens") console.warn("Anthropic stop_reason", data.stop_reason, model);
    // The app reads content[0].text, so send it only the text blocks (no thinking blocks).
    if (Array.isArray(data.content)) data.content = data.content.filter((b) => b.type === "text");
    return res.status(anthropicRes.status).json(data);
  } catch (e) {
    console.error("Anthropic proxy error:", e?.message);
    return res.status(500).json({ error: "Upstream request failed" });
  }
}
