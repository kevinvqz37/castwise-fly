// api/rivers.js — cached proxy for OpenStreetMap waterways (Overpass API).
// Browsers can't call Overpass reliably (rate limits come back without CORS headers),
// so the app asks us per map tile and Vercel's CDN caches each tile for a week.
//   GET /api/rivers?tile=<z>/<x>/<y>&types=river|river,stream

export const maxDuration = 30;

const MIRRORS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

// Per-mirror timeout. See firstMirror() for how mirrors are tried.
const MIRROR_TIMEOUT_MS = 12000;

function tileBBox(z, x, y) {
  const n = 2 ** z;
  const lon = v => (v / n) * 360 - 180;
  const lat = v => (Math.atan(Math.sinh(Math.PI * (1 - (2 * v) / n))) * 180) / Math.PI;
  return [lat(y + 1), lon(x), lat(y), lon(x + 1)]; // s, w, n, e
}

async function queryMirror(url, q, signal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MIRROR_TIMEOUT_MS);
  const stop = () => ctrl.abort();
  signal.addEventListener("abort", stop);
  try {
    const r = await fetch(url, {
      method: "POST",
      body: "data=" + encodeURIComponent(q),
      headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "castwise-fly (fishing app)" },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

// Hedged requests: ask the first mirror, and only if it hasn't answered within HEDGE_MS (or has
// failed) ask the next one, and so on. The first good answer wins and the others are cancelled.
// The old version hit all three mirrors for every tile, tripling the load on volunteer-run
// servers (and the risk of being rate-limited or banned by them).
const HEDGE_MS = 2500;
function firstMirror(q) {
  const done = new AbortController();
  return new Promise((resolve, reject) => {
    let started = 0, failed = 0, timer = null;
    const next = () => {
      clearTimeout(timer);
      if (done.signal.aborted || started >= MIRRORS.length) return;
      const url = MIRRORS[started++];
      queryMirror(url, q, done.signal).then(
        data => { if (!done.signal.aborted) { done.abort(); clearTimeout(timer); resolve(data); } },
        err => {
          if (done.signal.aborted) return;
          console.warn("overpass mirror failed", url, err?.message);
          if (++failed === MIRRORS.length) { clearTimeout(timer); reject(err); } else next();
        });
      if (started < MIRRORS.length) timer = setTimeout(next, HEDGE_MS);
    };
    next();
  });
}

export default async function handler(req, res) {
  const m = /^(\d{1,2})\/(\d+)\/(\d+)$/.exec(String(req.query.tile || ""));
  const types = req.query.types === "river,stream" ? "river|stream" : "river";
  if (!m) return res.status(400).json({ error: "bad tile" });
  const [z, x, y] = m.slice(1).map(Number);
  if (z < 8 || z > 14) return res.status(400).json({ error: "zoom 8-14 only" });

  const [s, w, n, e] = tileBBox(z, x, y).map(v => v.toFixed(5));
  const q = `[out:json][timeout:25];way["waterway"~"^(${types})$"](${s},${w},${n},${e});out geom qt;`;

  try {
    const data = await firstMirror(q);
    const ways = (data.elements || [])
      .filter(el => el.geometry && el.geometry.length > 1)
      .map(el => ({
        n: el.tags?.name || "",
        t: el.tags?.waterway === "river" ? "r" : "s",
        g: el.geometry.map(p => [Math.round(p.lat * 1e5) / 1e5, Math.round(p.lon * 1e5) / 1e5]),
      }));
    res.setHeader("Cache-Control", "public, s-maxage=604800, stale-while-revalidate=2592000");
    return res.status(200).json({ ways });
  } catch {
    // All mirrors failed. Cache the miss briefly so a burst of tile requests for a
    // down region doesn't hammer every mirror again within the same few seconds,
    // but don't cache it for long since mirrors recover quickly.
    res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=60");
    return res.status(502).json({ error: "river data unavailable" });
  }
}
