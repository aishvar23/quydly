#!/usr/bin/env node
// Reels IG publisher: off by default, QA + recorded human approval (hash-bound,
// expiring) required, dry run by default, REELS container via instagram-graph.js.
// Mocked Graph fetch, no network. Usage: node --test test/reels-publisher.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { reelsConfig } from "../lib/reels/config.js";
import { publishReel, PublishRefused } from "../lib/reels/publisher.js";
import { recordApproval } from "../lib/reels/review.js";
import * as ig from "../lib/social/instagram-graph.js";

const NOW = new Date("2026-12-05T18:00:00Z");
const CAPTION = "Lakeview's rail line waited seven years.\n\nSources: AP, Reuters";
const URL_OK = "https://cdn.example.com/reels/lakeview/final.mp4";

function job({ qa = true, approve = true, approvedAt = NOW } = {}) {
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "reels-pub-"));
  const videoPath = path.join(jobDir, "final.mp4");
  fs.writeFileSync(videoPath, "mp4-bytes-v1");
  fs.writeFileSync(path.join(jobDir, "qa_report.json"), JSON.stringify({ pass: qa }));
  if (approve) recordApproval({ jobDir, point: "R3", approver: "Test Editor", videoPath, caption: CAPTION, expiryHours: 6, now: approvedAt });
  return { jobDir, videoPath };
}

function graphMock() {
  const f = async (url, opts = {}) => {
    f.calls.push({ url, body: opts.body ? Object.fromEntries(new URLSearchParams(opts.body)) : null });
    if (/\/media_publish$/.test(url)) return { ok: true, json: async () => ({ id: "MEDIA-1" }) };
    if (/\/media$/.test(url)) return { ok: true, json: async () => ({ id: "CONTAINER-1" }) };
    return { ok: true, json: async () => ({ status_code: "FINISHED" }) };
  };
  f.calls = [];
  return f;
}
const CREDS = { igUserId: "1784", accessToken: "tok", graphVersion: "v21.0" };

test("publishing is OFF by default", async () => {
  const { jobDir, videoPath } = job();
  await assert.rejects(publishReel({ jobDir, videoPath, caption: CAPTION, videoUrl: URL_OK, config: reelsConfig({}), now: NOW }), (e) => e instanceof PublishRefused && e.code === "disabled");
});

test("refuses without QA pass, without approval, after expiry, after the file or caption changes", async () => {
  const cfg = reelsConfig({ REELS_PUBLISH_ENABLED: "true" });
  const a = job({ qa: false });
  await assert.rejects(publishReel({ ...a, caption: CAPTION, videoUrl: URL_OK, config: cfg, now: NOW }), { code: "qa_failed" });
  const b = job({ approve: false });
  await assert.rejects(publishReel({ ...b, caption: CAPTION, videoUrl: URL_OK, config: cfg, now: NOW }), { code: "approval_missing" });
  const c = job({ approvedAt: new Date(NOW.getTime() - 7 * 3.6e6) });
  await assert.rejects(publishReel({ ...c, caption: CAPTION, videoUrl: URL_OK, config: cfg, now: NOW }), { code: "approval_expired" });
  const d = job();
  fs.writeFileSync(d.videoPath, "mp4-bytes-v2");
  await assert.rejects(publishReel({ ...d, caption: CAPTION, videoUrl: URL_OK, config: cfg, now: NOW }), { code: "approval_sha_mismatch" });
  const e = job();
  await assert.rejects(publishReel({ ...e, caption: CAPTION + "!", videoUrl: URL_OK, config: cfg, now: NOW }), { code: "approval_caption_mismatch" });
  const r = job();
  recordApproval({ jobDir: r.jobDir, point: "R3", approver: "Test Editor", decision: "rejected", videoPath: r.videoPath, caption: CAPTION, now: NOW });
  await assert.rejects(publishReel({ ...r, caption: CAPTION, videoUrl: URL_OK, config: cfg, now: NOW }), { code: "approval_not_approved" });
});

test("refuses at the daily cap and without a public HTTPS URL", async () => {
  const cfg = reelsConfig({ REELS_PUBLISH_ENABLED: "true" });
  const a = job();
  await assert.rejects(publishReel({ ...a, caption: CAPTION, videoUrl: URL_OK, config: cfg, postedToday: 3, now: NOW }), { code: "daily_cap" });
  await assert.rejects(publishReel({ ...a, caption: CAPTION, videoUrl: "file:///tmp/final.mp4", config: cfg, now: NOW }), { code: "no_public_url" });
});

test("enabled + approved → DRY RUN by default: no Graph call, REELS params logged", async () => {
  const { jobDir, videoPath } = job();
  const fetchImpl = graphMock();
  const logs = [];
  const r = await publishReel({ jobDir, videoPath, caption: CAPTION, videoUrl: URL_OK, config: reelsConfig({ REELS_PUBLISH_ENABLED: "true" }), env: {}, now: NOW, fetchImpl, logger: (l) => logs.push(JSON.parse(l)) });
  assert.equal(r.dryRun, true);
  assert.equal(r.platformPostId, "DRYRUN-reel");
  assert.equal(fetchImpl.calls.length, 0);
  assert.deepEqual(logs[0].container_params, { media_type: "REELS", share_to_feed: "true", is_ai_generated: "true" });
  assert.equal(r.approvedBy, "Test Editor");
  assert.ok(fs.existsSync(path.join(jobDir, "publish.dry-run.json")));
});

test("live (mocked Graph): REELS container → poll → media_publish with is_ai_generated", async () => {
  const { jobDir, videoPath } = job();
  const fetchImpl = graphMock();
  const cfg = reelsConfig({ REELS_PUBLISH_ENABLED: "true", REELS_PUBLISH_DRY_RUN: "false" });
  const r = await publishReel({ jobDir, videoPath, caption: CAPTION, videoUrl: URL_OK, coverUrl: "https://cdn.example.com/cover.jpg", config: cfg, now: NOW, fetchImpl, sleepImpl: async () => {}, creds: CREDS });
  assert.equal(r.dryRun, false);
  assert.equal(r.platformPostId, "MEDIA-1");
  const create = fetchImpl.calls[0];
  assert.match(create.url, /\/v21\.0\/1784\/media$/);
  assert.equal(create.body.media_type, "REELS");
  assert.equal(create.body.video_url, URL_OK);
  assert.equal(create.body.is_ai_generated, "true");
  assert.equal(create.body.cover_url, "https://cdn.example.com/cover.jpg");
  assert.equal(create.body.caption, CAPTION);
  assert.match(fetchImpl.calls[fetchImpl.calls.length - 1].url, /media_publish$/);
});

test("instagram-graph reel path stays backward compatible (no reelOptions → share_to_feed only)", async () => {
  const fetchImpl = graphMock();
  await ig.publish({ post_text: "x" }, { creds: CREDS, reelUrl: URL_OK, fetchImpl, sleepImpl: async () => {} });
  assert.equal(fetchImpl.calls[0].body.share_to_feed, "true");
  assert.equal(fetchImpl.calls[0].body.is_ai_generated, undefined);
});
