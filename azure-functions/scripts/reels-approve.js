#!/usr/bin/env node
// Record a HUMAN review decision. Operator-only — agents and pipeline stages
// never run this. The approval binds to the current artifact hashes (R1/R2) or
// to the exact MP4 + IG caption (R3, expires after REELS_APPROVAL_EXPIRY_HOURS).
//
//   node scripts/reels-approve.js --job <dir> --point R1 --approver "Jane Doe" [--decision approved|rejected|changes_requested] [--notes "..."]
//   node scripts/reels-approve.js --job <dir> --point R3 --approver "Jane Doe"   (uses render/final.mp4 + ig_caption.txt)

import fs from "node:fs";
import path from "node:path";
import { reelsConfig } from "../lib/reels/config.js";
import { recordApproval, checkReview } from "../lib/reels/review.js";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const jobDir = opt("--job"), point = opt("--point"), approver = opt("--approver");
if (!jobDir || !["R1", "R2", "R3"].includes(point) || !approver) {
  console.error('usage: reels-approve.js --job <dir> --point R1|R2|R3 --approver "<human name>" [--decision ...] [--notes ...]');
  process.exit(2);
}
const config = reelsConfig(process.env);
const extra = point === "R3"
  ? { videoPath: path.join(jobDir, "render", "final.mp4"), caption: fs.readFileSync(path.join(jobDir, "ig_caption.txt"), "utf8"), expiryHours: config.approval.expiryHours }
  : {};
const doc = recordApproval({ jobDir, point, approver, decision: opt("--decision") || "approved", notes: opt("--notes"), ...extra });
console.log(JSON.stringify({ recorded: doc, status: point === "R3" ? doc.decision : checkReview(jobDir, point).status }, null, 2));
