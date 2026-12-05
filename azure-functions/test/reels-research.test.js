#!/usr/bin/env node
// Reels backstory-first research + claim verification + R1 review. Fixtures only, no network.
// Usage: node --test test/reels-research.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { reelsConfig } from "../lib/reels/config.js";
import { Ledger, createSpendGuard } from "../lib/reels/budget.js";
import { FixtureProvider, AnthropicProvider, parseJsonReply } from "../lib/reels/llm.js";
import { domainInfo, pairIndependence, verifyClaims } from "../lib/reels/independence.js";
import { runResearch, fixtureFetcher, ResearchError } from "../lib/reels/research.js";
import { checkReview, recordApproval } from "../lib/reels/review.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "reels", "lakeview");
const read = (n) => JSON.parse(fs.readFileSync(path.join(FIX, n), "utf8"));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "reels-research-"));

test("allowlist: tiers, .gov suffix rule, blocked and unknown domains", () => {
  assert.equal(domainInfo("https://www.reuters.com/x").tier, "A");
  assert.equal(domainInfo("https://apnews.com/article/x").group, "AP");
  assert.deepEqual(domainInfo("https://www.lakeviewtransit.gov/minutes"), { domain: "lakeviewtransit.gov", group: "lakeviewtransit.gov", tier: "A" });
  assert.equal(domainInfo("https://www.reddit.com/r/x"), null);
  assert.equal(domainInfo("https://some-blog.example/post"), null);
  assert.equal(domainInfo("https://en.wikipedia.org/wiki/X").neverCounts, true);
});

test("independence: syndicated wire copy is not independent", () => {
  const wire = "The board voted 7-2 on Thursday to approve a $2.4 billion rail extension, ending years of debate over the project, officials said in a statement released after the meeting ended late in the evening.";
  const ev = pairIndependence({ url: "https://apnews.com/a" }, { url: "https://www.nbcnews.com/b" }, wire, wire);
  assert.equal(ev.independent, false);
  assert.ok(ev.reasons.includes("near-duplicate / syndicated"));
});

test("verifyClaims: 2 independent sources → verified; 1 → single_source; fake excerpt → unverified", () => {
  const sources = { sources: [
    { sourceId: "s1", url: "https://apnews.com/a", tier: "A" },
    { sourceId: "s2", url: "https://www.reuters.com/b", tier: "A" },
  ] };
  const texts = { s1: "The council voted 5-4 to pass the budget on Monday night.", s2: "Lawmakers passed the spending plan in a 5-4 vote, a narrow margin." };
  const facts = { claims: [
    { claimId: "a", support: [{ sourceId: "s1", excerpt: "voted 5-4" }, { sourceId: "s2", excerpt: "in a 5-4 vote" }] },
    { claimId: "b", support: [{ sourceId: "s1", excerpt: "on Monday night" }] },
    { claimId: "c", support: [{ sourceId: "s2", excerpt: "unanimously" }] },
  ] };
  const { facts: out, problems } = verifyClaims(facts, sources, texts);
  assert.deepEqual(out.claims.map((c) => c.status), ["verified", "single_source", "unverified"]);
  assert.match(problems[0], /fabricated citation/);
});

test("runResearch (fixtures): backstory-first R1 packet, allowlist filter, statuses, $0 ledger", async () => {
  const cfg = reelsConfig({});
  const ledger = new Ledger();
  const guard = createSpendGuard({ config: cfg, ledger, videoId: "lakeview" });
  const provider = new FixtureProvider({ dir: FIX, guard });
  const jobDir = tmp();
  const r = await runResearch({ story: read("story.json"), provider, fetcher: fixtureFetcher(read("pages.json")), config: cfg, jobDir });

  assert.ok(r.sources.rejected.some((x) => /reddit/.test(x.url)), "reddit is rejected");
  const st = Object.fromEntries(r.facts.claims.map((c) => [c.claimId, c.status]));
  assert.equal(st.c1, "verified");
  assert.equal(st.c5, "verified"); // wikipedia support ignored, still 2 independent others
  assert.equal(st.c8, "single_source");
  assert.equal(st.c9, "unverified");
  assert.deepEqual(r.report.backstoryProblems, []);
  assert.equal(r.report.ok, true);
  for (const f of ["backstory.json", "facts.json", "sources.json", "review/R1.json"]) assert.ok(fs.existsSync(path.join(jobDir, f)), f);
  assert.deepEqual(provider.calls.map((c) => c.stage), ["plan", "research", "extract", "backstory"]);
  assert.equal(guard.spent, 0);
  assert.equal(ledger.records().length, 4);

  // R1 needs a recorded human approval, and any later edit voids it.
  assert.equal(checkReview(jobDir, "R1").status, "missing");
  assert.throws(() => recordApproval({ jobDir, point: "R1", approver: "" }), /named human approver/);
  recordApproval({ jobDir, point: "R1", approver: "Test Editor" });
  assert.equal(checkReview(jobDir, "R1").status, "approved");
  fs.appendFileSync(path.join(jobDir, "backstory.json"), "\n");
  assert.equal(checkReview(jobDir, "R1").status, "sha_mismatch");
  fs.rmSync(jobDir, { recursive: true, force: true });
});

test("runResearch: a backstory citing a single-source claim is flagged", async () => {
  const cfg = reelsConfig({});
  const guard = createSpendGuard({ config: cfg, ledger: new Ledger(), videoId: "x" });
  const bs = read("backstory.json");
  bs.timeline.push({ date: "2027", event: "Construction starts", claimIds: ["c8"] });
  const responses = Object.fromEntries(["plan", "research", "extract"].map((s) => [s, read(`${s}.json`)]));
  responses.backstory = bs;
  const jobDir = tmp();
  const r = await runResearch({ story: read("story.json"), provider: new FixtureProvider({ responses, guard }), fetcher: fixtureFetcher(read("pages.json")), config: cfg, jobDir });
  assert.equal(r.report.ok, false);
  assert.ok(r.report.backstoryProblems.some((p) => /c8, which is single_source/.test(p)));
  fs.rmSync(jobDir, { recursive: true, force: true });
});

test("runResearch: fewer than 2 usable sources stops the job", async () => {
  const cfg = reelsConfig({});
  const guard = createSpendGuard({ config: cfg, ledger: new Ledger(), videoId: "y" });
  const story = { ...read("story.json"), source_documents: [] };
  const responses = { plan: read("plan.json"), research: { sources: [{ url: "https://www.reddit.com/r/a" }] } };
  await assert.rejects(runResearch({ story, provider: new FixtureProvider({ responses, guard }), fetcher: fixtureFetcher({}), config: cfg, jobDir: tmp() }), ResearchError);
});

test("AnthropicProvider: refuses offline even with an injected client; live path is guarded and ledgered", async () => {
  const fake = { calls: 0, messages: { create: async () => { fake.calls++; return { model: "claude-sonnet-5-5", usage: { input_tokens: 1000, output_tokens: 200, server_tool_use: { web_search_requests: 2 } }, content: [{ type: "text", text: "```json\n{\"ok\":true}\n```" }] }; } } };
  const off = reelsConfig({});
  const p0 = new AnthropicProvider({ config: off, guard: createSpendGuard({ config: off, ledger: new Ledger(), videoId: "a" }), env: { ANTHROPIC_API_KEY: "k" }, client: fake });
  await assert.rejects(p0.complete({ stage: "plan", model: "claude-sonnet-5-5", prompt: "x", maxTokens: 10 }), /QUYDLY_REELS_LIVE/);
  assert.equal(fake.calls, 0);

  const on = reelsConfig({ QUYDLY_REELS_LIVE: "1" });
  const ledger = new Ledger();
  const p1 = new AnthropicProvider({ config: on, guard: createSpendGuard({ config: on, ledger, videoId: "b" }), env: { ANTHROPIC_API_KEY: "k" }, client: fake });
  const r = await p1.complete({ stage: "research", model: "claude-sonnet-5-5", prompt: "x", maxTokens: 500, webSearch: 2 });
  assert.deepEqual(r.json, { ok: true });
  assert.equal(r.usd, 0.024); // 1000*2/1e6 + 200*10/1e6 + 2*0.01
  assert.equal(ledger.records()[0].usd, 0.024);

  // A call whose worst case breaks the cap never reaches the client.
  const tiny = reelsConfig({ QUYDLY_REELS_LIVE: "1", REELS_MAX_USD_PER_VIDEO: "0.01" });
  const p2 = new AnthropicProvider({ config: tiny, guard: createSpendGuard({ config: tiny, ledger: new Ledger(), videoId: "c" }), env: { ANTHROPIC_API_KEY: "k" }, client: fake });
  const before = fake.calls;
  await assert.rejects(p2.complete({ stage: "script", model: "claude-opus-5-5", prompt: "x", maxTokens: 4000 }), /per-video cap/);
  assert.equal(fake.calls, before);
});

test("parseJsonReply handles fenced and bare JSON", () => {
  assert.deepEqual(parseJsonReply("here: {\"a\":1} done"), { a: 1 });
  assert.throws(() => parseJsonReply("no json"), /no JSON/);
});
