// Human review points + hash-bound approvals (ported from Robotics 101
// `authoring/review.py` and `publish/youtube_stub.py`, design v1 §6.3).
//
//   R1 = backstory + fact sheet + sources   (approve before any script is written)
//   R2 = script + gate report               (embeds the R1 packet hash: changing R1 voids R2)
//   R3 = the final MP4 + IG caption         (sha256-bound, expires after N hours)
//
// Approvals are written ONLY by recordApproval(), called from the operator CLI
// (scripts/reels-approve.js) with a named human approver. No pipeline stage,
// and no agent, ever writes one.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const POINTS = {
  R1: ["backstory.json", "facts.json", "sources.json"],
  R2: ["script.json", "script_report.json"],
};

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
export const sha256File = (p) => sha256(fs.readFileSync(p));

export function packet(jobDir, point) {
  if (!POINTS[point]) throw new Error(`unknown review point ${point} (R1, R2; R3 is the final video)`);
  const artifacts = {};
  for (const name of POINTS[point]) {
    const p = path.join(jobDir, name);
    if (!fs.existsSync(p)) throw Object.assign(new Error(`${point} packet needs ${name} in ${jobDir}`), { code: "MISSING" });
    artifacts[name] = sha256File(p);
  }
  const doc = { point, jobId: path.basename(jobDir), artifacts, previous: null };
  if (point === "R2") doc.previous = { point: "R1", packetSha256: packetSha256(packet(jobDir, "R1")) };
  return doc;
}
export const packetSha256 = (doc) => sha256(canonical(doc));

export function writePacket(jobDir, point, extra = {}) {
  const doc = packet(jobDir, point);
  const file = path.join(jobDir, "review", `${point}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...doc, summary: extra.summary ?? null }, null, 2));
  return { path: file, sha256: packetSha256(doc) };
}

export const approvalPath = (jobDir, point) => path.join(jobDir, "review", `${point}.approval.json`);

function readApproval(jobDir, point) {
  const p = approvalPath(jobDir, point);
  if (!fs.existsSync(p)) return { missing: true };
  try { return { doc: JSON.parse(fs.readFileSync(p, "utf8")) }; } catch { return { invalid: true }; }
}

export function checkReview(jobDir, point) {
  let cur;
  try { cur = packetSha256(packet(jobDir, point)); } catch (e) {
    if (e.code === "MISSING") return { point, status: "missing", message: e.message };
    throw e;
  }
  const r = readApproval(jobDir, point);
  if (r.missing) return { point, status: "missing", packetSha256: cur, message: `no ${point}.approval.json; a human must approve packet ${cur}` };
  const d = r.doc;
  if (r.invalid || !d || d.point !== point || !d.approver || !d.approvedSha256 || !d.decision) return { point, status: "invalid" };
  if (d.decision !== "approved") return { point, status: "not_approved", reviewer: d.approver, message: `decision is ${d.decision}` };
  if (d.approvedSha256 !== cur) return { point, status: "sha_mismatch", packetSha256: cur, approvedSha256: d.approvedSha256, message: "an artifact changed since this review was approved" };
  if (point === "R2") {
    const r1 = checkReview(jobDir, "R1");
    if (r1.status !== "approved") return { point, status: "stale_chain", message: `R1 is ${r1.status}: an R1 change voids R2` };
  }
  return { point, status: "approved", reviewer: d.approver, approvedAt: d.approvedAt, packetSha256: cur };
}

// R3 binds to the exact MP4 bytes and the exact caption text.
export function r3Subject({ videoPath, caption }) {
  return { videoSha256: sha256File(videoPath), captionSha256: sha256(String(caption)) };
}

// Operator-only: record a HUMAN decision. Refuses without a named approver.
export function recordApproval({ jobDir, point, approver, decision = "approved", notes = null, videoPath = null, caption = null, expiryHours = 6, now = new Date() }) {
  if (!approver || !String(approver).trim()) throw new Error("recordApproval: a named human approver is required");
  if (!["approved", "rejected", "changes_requested"].includes(decision)) throw new Error(`recordApproval: bad decision ${decision}`);
  let doc;
  if (point === "R3") {
    if (!videoPath || caption == null) throw new Error("recordApproval R3 needs videoPath and caption");
    const s = r3Subject({ videoPath, caption });
    doc = { point, decision, approver: String(approver).trim(), notes, approvedSha256: s.videoSha256, captionSha256: s.captionSha256, platforms: ["instagram"], approvedAt: now.toISOString(), expiresAt: new Date(now.getTime() + expiryHours * 3.6e6).toISOString() };
  } else {
    doc = { point, decision, approver: String(approver).trim(), notes, approvedSha256: packetSha256(packet(jobDir, point)), approvedAt: now.toISOString() };
  }
  const file = approvalPath(jobDir, point);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  return doc;
}

// Publisher check: R3 must be approved, unexpired, and match the file + caption NOW.
export function checkPublishApproval({ jobDir, videoPath, caption, now = new Date() }) {
  const r = readApproval(jobDir, "R3");
  if (r.missing) return { status: "missing", message: "no recorded human approval (R3) for this reel" };
  const d = r.doc;
  if (r.invalid || !d || d.point !== "R3" || !d.approver || !d.approvedSha256) return { status: "invalid" };
  if (d.decision !== "approved") return { status: "not_approved", message: `decision is ${d.decision}` };
  if (!d.expiresAt || Date.parse(d.expiresAt) <= now.getTime()) return { status: "expired", message: `approval expired at ${d.expiresAt}` };
  if (!fs.existsSync(videoPath)) return { status: "missing_video" };
  const s = r3Subject({ videoPath, caption });
  if (s.videoSha256 !== d.approvedSha256) return { status: "sha_mismatch", message: "the MP4 changed since it was approved" };
  if (s.captionSha256 !== d.captionSha256) return { status: "caption_mismatch", message: "the caption changed since it was approved" };
  return { status: "approved", approver: d.approver, approvedAt: d.approvedAt, expiresAt: d.expiresAt };
}
