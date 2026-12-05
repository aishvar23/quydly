#!/usr/bin/env node
// Reels script/critique/revise loop, deterministic gates, AI-visual policy, R2. Fixtures only.
// Usage: node --test test/reels-script.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { reelsConfig } from "../lib/reels/config.js";
import { Ledger, createSpendGuard } from "../lib/reels/budget.js";
import { FixtureProvider } from "../lib/reels/llm.js";
import { runResearch, fixtureFetcher } from "../lib/reels/research.js";
import { runScript, scriptGates, numberTokens, rubricResult } from "../lib/reels/script.js";
import { visualProblems, requiredLabel } from "../lib/reels/visual-policy.js";
import { checkReview, recordApproval } from "../lib/reels/review.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "reels", "lakeview");
const read = (n) => JSON.parse(fs.readFileSync(path.join(FIX, n), "utf8"));

async function researched() {
  const cfg = reelsConfig({});
  const guard = createSpendGuard({ config: cfg, ledger: new Ledger(), videoId: "lakeview" });
  const provider = new FixtureProvider({ dir: FIX, guard });
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "reels-script-"));
  const r = await runResearch({ story: read("story.json"), provider, fetcher: fixtureFetcher(read("pages.json")), config: cfg, jobDir });
  return { cfg, provider, jobDir, facts: r.facts };
}

test("numberTokens normalises money, percent and vote tallies", () => {
  assert.deepEqual(numberTokens("A $2.4 billion plan, up 12% after a 7-2 vote in 2019"), ["2.4 billion", "12 percent", "7-2", "2019"]);
});

test("script refuses to start before a human approves R1", async () => {
  const { cfg, provider, jobDir } = await researched();
  await assert.rejects(runScript({ jobDir, provider, config: cfg }), /R1 \(backstory\) is missing/);
});

test("draft with an invented number + banned phrase is caught, revised, and passes at round 2 → R2", async () => {
  const { cfg, provider, jobDir } = await researched();
  recordApproval({ jobDir, point: "R1", approver: "Test Editor" });
  const { report, r2 } = await runScript({ jobDir, provider, config: cfg, entities: ["Maria Ortiz"] });
  assert.equal(report.status, "pass");
  assert.equal(report.rounds.length, 2);
  const r0 = report.rounds[0].gateProblems.join("\n");
  assert.match(r0, /number "3 billion" is not in a cited verified claim/);
  assert.match(r0, /banned phrase "in a shocking turn"/);
  assert.match(r0, /hook is \d+ words/);
  assert.deepEqual(report.final.problems, []);
  assert.ok(report.final.estSeconds >= 45 && report.final.estSeconds <= 90);
  assert.ok(fs.existsSync(r2.path));
  assert.equal(checkReview(jobDir, "R2").status, "missing");
  recordApproval({ jobDir, point: "R2", approver: "Test Editor" });
  assert.equal(checkReview(jobDir, "R2").status, "approved");
  // Changing the backstory after R2 voids the chain.
  fs.appendFileSync(path.join(jobDir, "backstory.json"), " ");
  assert.equal(checkReview(jobDir, "R2").status, "sha_mismatch"); // R2 embeds the R1 hash
});

test("gates: single-source claim, non-verbatim quote, missing visual", async () => {
  const { cfg, facts } = await researched();
  const s = read("revise.1.json");
  s.beats[2].claimIds = ["c8"];
  s.beats[3].narration = 'Ortiz said "This line links people with work."';
  s.beats[4].visual = null;
  const g = scriptGates(s, facts, { config: cfg });
  const all = g.problems.join("\n");
  assert.match(all, /c8, which is single_source/);
  assert.match(all, /quote is not verbatim/);
  assert.match(all, /no visual/);
});

test("rubric: needs every item ≥ 8 and mean ≥ 8.5 across both critics", () => {
  const cfg = reelsConfig({}).script;
  assert.equal(rubricResult([read("critique.1.json"), read("critique2.1.json")], cfg).pass, false);
  assert.equal(rubricResult([read("critique.2.json"), read("critique2.2.json")], cfg).pass, true);
});

test("visual policy: generative AI off by default; when on, real people / events / photoreal are refused", () => {
  const off = reelsConfig({});
  assert.match(visualProblems({ type: "ai_image", prompt: "abstract rail map" }, { config: off })[0], /generative AI visuals are off/);
  const on = reelsConfig({ REELS_GENERATIVE_VISUALS_ENABLED: "true" });
  const bad = visualProblems({ type: "ai_image", prompt: "photorealistic Maria Ortiz at the protest", nonPhotoreal: false }, { config: on, entities: ["Maria Ortiz"] }).join("\n");
  assert.match(bad, /depictsRealPerson=false/);
  assert.match(bad, /non-photoreal/);
  assert.match(bad, /actual event/);
  assert.match(bad, /real person\/organisation \(Maria Ortiz\)/);
  const ok = { type: "ai_image", prompt: "flat isometric diagram of a train line, pastel shapes", nonPhotoreal: true, depictsRealPerson: false, depictsActualEvent: false };
  assert.deepEqual(visualProblems(ok, { config: on }), []);
  assert.equal(requiredLabel(ok, on), "AI illustration");
  assert.equal(requiredLabel({ type: "illustration" }, off), "Illustration");
  assert.equal(requiredLabel({ type: "number_card" }, off), null);
  assert.match(visualProblems({ type: "photo", asset: { sourceUrl: "https://x" } }, { config: off })[0], /provenance/);
});
