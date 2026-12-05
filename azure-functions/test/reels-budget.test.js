#!/usr/bin/env node
// Reels pipeline — config defaults + spending-cap guard. No network.
// Usage: node --test test/reels-budget.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { reelsConfig } from "../lib/reels/config.js";
import {
  Budget, BudgetExceeded, Ledger, createSpendGuard, priceLlm, priceTts, requireLive, loadPrices,
} from "../lib/reels/budget.js";

test("config: safe defaults — offline, publishing off, dry run, gate log-only, no generative footage", () => {
  const c = reelsConfig({});
  assert.equal(c.live, false);
  assert.equal(c.publish.enabled, false);
  assert.equal(c.publish.dryRun, true);
  assert.equal(c.gate.mode, "log_only");
  assert.equal(c.visuals.generativeEnabled, false);
  assert.equal(c.budget.perVideoUsd, 8);
  assert.equal(c.budget.monthUsd, 600);
});

test("config: live needs exactly '1'; dry run only off when explicitly false", () => {
  assert.equal(reelsConfig({ QUYDLY_REELS_LIVE: "true" }).live, false);
  assert.equal(reelsConfig({ QUYDLY_REELS_LIVE: "1" }).live, true);
  assert.equal(reelsConfig({ REELS_PUBLISH_ENABLED: "true" }).publish.dryRun, true);
  assert.equal(reelsConfig({ REELS_PUBLISH_DRY_RUN: "false" }).publish.dryRun, false);
  assert.equal(reelsConfig({ REELS_MAX_USD_PER_VIDEO: "3.5", REELS_MAX_USD_MONTH: "40" }).budget.perVideoUsd, 3.5);
});

test("prices: verified, cites the official page, Opus/Sonnet/Haiku 5.5 list prices", () => {
  const p = loadPrices();
  assert.equal(p.verified, true);
  assert.match(p.anthropic.source, /docs\.anthropic\.com/);
  assert.equal(priceLlm("claude-opus-5-5", { inputTokens: 1e6, outputTokens: 1e6 }), 24);
  assert.equal(priceLlm("claude-sonnet-5-5", { inputTokens: 1e6, outputTokens: 0, searches: 10 }), 2.1);
  assert.equal(priceTts("eleven_v4", 1200), 0.096);
  assert.throws(() => priceLlm("unknown-model", {}), /no price/);
});

test("budget: per-video cap is checked BEFORE the call", () => {
  const b = new Budget({ perVideoUsd: 1, stageCapsUsd: {} });
  b.check("script", 0.6);
  b.charge("script", 0.6);
  assert.throws(() => b.check("revise", 0.5), (e) => e instanceof BudgetExceeded && /per-video cap/.test(e.message));
});

test("budget: stage cap and monthly cap", () => {
  const b = new Budget({ perVideoUsd: 10, monthUsd: 5, monthSpent: 4.8, stageCapsUsd: { research: 0.3 } });
  assert.throws(() => b.check("research", 0.31), /stage cap/);
  assert.throws(() => b.check("script", 0.25), /monthly cap/);
  b.check("script", 0.2);
});

test("guard: records to the ledger, sums the month across instances, aborts on breach", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reels-ledger-"));
  const file = path.join(dir, "ledger.jsonl");
  const now = () => new Date("2026-12-05T12:00:00Z");
  const cfg = reelsConfig({ REELS_MAX_USD_PER_VIDEO: "1", REELS_MAX_USD_MONTH: "1.5" });

  const g1 = createSpendGuard({ config: cfg, ledger: new Ledger({ path: file, now }), videoId: "v1" });
  g1.before("script", 0.5);
  g1.after("script", { provider: "anthropic", model: "claude-opus-5-5", usd: 0.9 });
  assert.equal(g1.spent, 0.9);

  // A second video sees the month's 0.9 already spent.
  const g2 = createSpendGuard({ config: cfg, ledger: new Ledger({ path: file, now }), videoId: "v2" });
  assert.throws(() => g2.before("script", 0.7), /monthly cap/);
  // Once aborted, every later call is refused too.
  assert.throws(() => g2.before("script", 0.01), /aborted earlier/);

  // A real cost above the cap (worst case under-estimated) aborts after the charge.
  const g3 = createSpendGuard({ config: reelsConfig({ REELS_MAX_USD_PER_VIDEO: "0.2" }), ledger: new Ledger({ now }), videoId: "v3" });
  g3.before("plan", 0.1);
  assert.throws(() => g3.after("plan", { provider: "anthropic", usd: 0.25 }), /aborting/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("requireLive: refuses without the live switch or the key, never echoes the key", () => {
  const off = reelsConfig({});
  assert.throws(() => requireLive(off, { ANTHROPIC_API_KEY: "sk-test" }, "ANTHROPIC_API_KEY"), /QUYDLY_REELS_LIVE/);
  const on = reelsConfig({ QUYDLY_REELS_LIVE: "1" });
  assert.throws(() => requireLive(on, {}, "ANTHROPIC_API_KEY"), /ANTHROPIC_API_KEY is not set/);
  try { requireLive(off, { ANTHROPIC_API_KEY: "sk-secret-value" }, "ANTHROPIC_API_KEY"); } catch (e) {
    assert.ok(!e.message.includes("sk-secret-value"));
  }
});
