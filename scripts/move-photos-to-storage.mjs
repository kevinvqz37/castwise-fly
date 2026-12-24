// One-time move: photos embedded in Firestore docs (photoBase64) → Firebase Storage (photoURL).
// Covers the community feed (catches) and tournament entries (tournamentSubmissions).
// Run once Storage is enabled for the project (Firebase console → Storage → Get started).
//
//   FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" node scripts/move-photos-to-storage.mjs          # dry run
//   FIREBASE_SERVICE_ACCOUNT="$(cat service-account.json)" node scripts/move-photos-to-storage.mjs --write  # apply
import crypto from "node:crypto";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";

const BUCKET = "castwise-fly.firebasestorage.app";
const write = process.argv.includes("--write");
initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "{}")), storageBucket: BUCKET });
const db = getFirestore();
const bucket = getStorage().bucket();

async function move(collection, pathFor) {
  const snap = await db.collection(collection).get();
  let moved = 0, bytes = 0, skipped = 0;
  for (const d of snap.docs) {
    const x = d.data();
    const m = /^data:(image\/[a-z]+);base64,(.+)$/s.exec(x.photoBase64 || "");
    if (!m) { if (x.photoBase64) skipped++; continue; }
    const buf = Buffer.from(m[2], "base64");
    bytes += buf.length;
    moved++;
    if (!write) continue;
    const path = pathFor(d.id, x);
    const token = crypto.randomUUID();
    await bucket.file(path).save(buf, {
      contentType: m[1],
      metadata: { cacheControl: "public, max-age=31536000, immutable", metadata: { firebaseStorageDownloadTokens: token } },
    });
    const url = `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
    await d.ref.update({ photoURL: url, photoBase64: FieldValue.delete() });
  }
  console.log(`${collection}: ${snap.size} docs, ${moved} photos (${(bytes / 1048576).toFixed(1)} MB) ${write ? "moved" : "would move (dry run; add --write)"}${skipped ? `, ${skipped} not a data URL (left alone)` : ""}`);
}

const owner = x => String(x.ownerUid || x.userId || x.deviceId || "anon").replace(/[^A-Za-z0-9_-]/g, "");
await move("catches", (id, x) => `catches/${owner(x)}/migrated-${id}.jpg`);
await move("tournamentSubmissions", (id, x) => `tournaments/${String(x.tournamentId || "t").replace(/[^A-Za-z0-9_-]/g, "")}/${owner(x)}/migrated-${id}.jpg`);
