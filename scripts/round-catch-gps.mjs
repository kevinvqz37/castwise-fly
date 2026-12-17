// One-time cleanup: round the GPS on existing public catch posts to ~1 km (2 decimals),
// matching what the app and firestore.rules now allow for new posts.
//
//   FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" node scripts/round-catch-gps.mjs          # dry run
//   FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" node scripts/round-catch-gps.mjs --write  # apply
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const write = process.argv.includes("--write");
initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}")) });
const db = getFirestore();
const r2 = v => Math.round(v * 100) / 100;

const snap = await db.collection("catches").get();
let fix = 0, batch = db.batch(), inBatch = 0;
for (const d of snap.docs) {
  const { lat, lng } = d.data();
  if (typeof lat !== "number" || typeof lng !== "number") continue;
  if (r2(lat) === lat && r2(lng) === lng) continue;
  fix++;
  if (!write) continue;
  batch.update(d.ref, { lat: r2(lat), lng: r2(lng) });
  if (++inBatch === 400) { await batch.commit(); batch = db.batch(); inBatch = 0; }
}
if (write && inBatch) await batch.commit();
console.log(`${snap.size} catches checked, ${fix} with exact GPS ${write ? "rounded" : "would be rounded (dry run; add --write)"}`);
