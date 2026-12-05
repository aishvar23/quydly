#!/usr/bin/env node
// Reels orchestrator: stops at every human gate; never approves itself. Fixtures,
// mocked render runner, no network. Usage: node --test test/reels-pipeline.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { reelsConfig } from "../lib/reels/config.js";
import { Ledger, createSpendGuard } from "../lib/reels/budget.js";
import { FixtureProvider } from "../lib/reels/llm.js";
import { fixtureFetcher } from "../lib/reels/research.js";
import { runReelJob } from "../lib/reels/pipeline.js";
import { recordApproval } from "../lib/reels/review.js";
import { estimatedAlignment } from "../lib/reels/narration.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "reels", "lakeview");
const read = (n) => JSON.parse(fs.readFileSync(path.join(FIX, n), "utf8"));

test("gate → research → R1 stop → script → R2 stop → narration/props; spend $0; nothing approved by the pipeline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reels-pipe-"));
  const cfg = reelsConfig({ QUYDLY_REELS_LIVE: "1", ELEVENLABS_VOICE_ID: "voice123", REELS_TTS_CACHE_DIR: path.join(dir, "tts") });
  const guard = createSpendGuard({ config: cfg, ledger: new Ledger(), videoId: "lakeview" });
  const provider = new FixtureProvider({ dir: FIX, guard });
  const fetcher = fixtureFetcher(read("pages.json"));
  const jobDir = path.join(dir, "job");
  const fetchImpl = async (_u, opts) => {
    const text = JSON.parse(opts.body).text;
    return { ok: true, json: async () => ({ audio_base64: Buffer.from("mp3").toString("base64"), alignment: estimatedAlignment(text, 70) }) };
  };
  const base = { story: read("story.json"), jobDir, config: cfg, env: { ELEVENLABS_API_KEY: "xi" }, provider, fetcher, guard, fetchImpl, offlineVoice: false, render: false };

  let r = await runReelJob(base);
  assert.equal(r.status, "awaiting_r1");
  assert.equal(JSON.parse(fs.readFileSync(path.join(jobDir, "gate.json"))).proceed, true);
  r = await runReelJob(base);
  assert.equal(r.status, "awaiting_r1", "no self-approval");
  assert.equal(fs.existsSync(path.join(jobDir, "review", "R1.approval.json")), false);

  recordApproval({ jobDir, point: "R1", approver: "Test Editor" });
  r = await runReelJob(base);
  assert.equal(r.status, "awaiting_r2");
  r = await runReelJob(base);
  assert.equal(r.status, "awaiting_r2");

  recordApproval({ jobDir, point: "R2", approver: "Test Editor" });
  r = await runReelJob(base);
  assert.equal(r.status, "props_ready");
  for (const f of ["reel_props.json", "ig_caption.txt", "license_manifest.json", "narration/narration.json"]) assert.ok(fs.existsSync(path.join(jobDir, f)), f);
  assert.equal(guard.ledger.records().filter((x) => x.provider === "fixture").length, 10);
  assert.equal(guard.ledger.records().filter((x) => x.provider === "elevenlabs").length, 1);
  assert.equal(fs.existsSync(path.join(jobDir, "review", "R3.approval.json")), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
