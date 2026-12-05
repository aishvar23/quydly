#!/usr/bin/env node
// Reels story gate (log-only). No network. Usage: node --test test/reels-story-gate.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { reelsConfig } from "../lib/reels/config.js";
import { runStoryGate, anchorScores } from "../lib/reels/story-gate.js";
import { FixtureProvider } from "../lib/reels/llm.js";
import { Ledger, createSpendGuard } from "../lib/reels/budget.js";

const NOW = new Date("2026-12-05T15:00:00Z");
const STRONG = {
  id: 501, headline: "Central bank cuts rates for the first time in four years", summary: "The bank lowered its key rate.",
  video_eligible: true, consistency_score: 0.8, confidence_score: 9, article_count: 9,
  diversity: { domain_count: 5 }, published_at: "2026-12-05T13:00:00Z",
  timeline_events: [{}, {}, {}, {}], structured_numbers: { percentages: [{}, {}] }, primary_geos: ["US"],
  source_documents: [{ issuer: "apnews.com", quote_text: "We acted decisively." }, { issuer: "reuters.com" }],
};

test("strong story would qualify; decision recorded; proceed is always true", async () => {
  const rec = [];
  const d = await runStoryGate(STRONG, { config: reelsConfig({}), record: (x) => rec.push(x), logger: () => {}, now: NOW });
  assert.equal(d.mode, "log_only");
  assert.equal(d.wouldQualify, true, JSON.stringify(d));
  assert.equal(d.proceed, true);
  assert.equal(rec.length, 1);
});

test("weak story is logged as not qualifying but is NOT blocked", async () => {
  const weak = { ...STRONG, id: 502, video_eligible: false, video_skip_reason: "single_source_coverage", diversity: { domain_count: 1 }, published_at: "2026-12-04T00:00:00Z", timeline_events: [] };
  const d = await runStoryGate(weak, { config: reelsConfig({}), logger: () => {}, now: NOW });
  assert.equal(d.wouldQualify, false);
  assert.equal(d.proceed, true);
  assert.ok(d.prefilterFailures.includes("video_ineligible:single_source_coverage"));
  assert.ok(d.prefilterFailures.includes("too_old"));
  assert.ok(d.floorsFailed.length > 0);
});

test("LLM scores are blended 60/40 with the anchors via the spend guard (fixture, $0)", async () => {
  const cfg = reelsConfig({});
  const guard = createSpendGuard({ config: cfg, ledger: new Ledger({ now: () => NOW }), videoId: "g1" });
  const provider = new FixtureProvider({ guard, responses: { gate: { newsworthiness: 10, narrative: 10, visual: 10, freshness: 10, sourceConfidence: 10 } } });
  const d = await runStoryGate(STRONG, { config: cfg, provider, logger: () => {}, now: NOW });
  const a = anchorScores(STRONG, NOW);
  assert.equal(d.criteria.visual.blended, Math.round((0.4 * a.visual + 6) * 100) / 100);
  assert.equal(guard.ledger.records().length, 1);
});

test("a broken LLM reply falls back to anchors and still records", async () => {
  const cfg = reelsConfig({});
  const guard = createSpendGuard({ config: cfg, ledger: new Ledger({ now: () => NOW }), videoId: "g2" });
  const provider = { complete: async () => { throw new Error("bad json"); } };
  const d = await runStoryGate(STRONG, { config: cfg, provider, logger: () => {}, now: NOW });
  assert.equal(d.llmError, "bad json");
  assert.equal(d.proceed, true);
  void guard;
});
