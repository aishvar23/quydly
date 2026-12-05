#!/usr/bin/env node
// Run one reel job up to the next human gate.
//
// Offline (default — no paid call, fixtures + espeak-ng dry-run voice):
//   node scripts/reels-run.js --fixtures test/fixtures/reels/lakeview --job .reels/jobs/lakeview
// Live (paid; needs QUYDLY_REELS_LIVE=1 + keys; caps enforced):
//   QUYDLY_REELS_LIVE=1 node scripts/reels-run.js --story-id 1234 --job .reels/jobs/1234
// Flags: --no-render (stop after props), --story <file.json>
// Approvals are separate: scripts/reels-approve.js. Publishing: scripts/reels-publish.js.

import "dotenv/config";
import path from "node:path";
import fs from "node:fs";
import { reelsConfig } from "../lib/reels/config.js";
import { Ledger, createSpendGuard } from "../lib/reels/budget.js";
import { makeProvider } from "../lib/reels/llm.js";
import { fixtureFetcher, httpFetcher } from "../lib/reels/research.js";
import { runReelJob } from "../lib/reels/pipeline.js";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const flag = (k) => args.includes(k);

const config = reelsConfig(process.env);
const fixtures = opt("--fixtures");
if (!config.live && !fixtures) { console.error("offline mode needs --fixtures <dir> (or QUYDLY_REELS_LIVE=1 for a paid run)"); process.exit(2); }

let story;
if (opt("--story")) story = JSON.parse(fs.readFileSync(opt("--story"), "utf8"));
else if (fixtures) story = JSON.parse(fs.readFileSync(path.join(fixtures, "story.json"), "utf8"));
else if (opt("--story-id")) {
  const { getSupabase } = await import("../lib/clients.js");
  const { data, error } = await getSupabase().from("stories").select("*").eq("id", Number(opt("--story-id"))).single();
  if (error) { console.error(`story fetch failed: ${error.message}`); process.exit(1); }
  story = data;
}
if (!story) { console.error("need --story, --story-id or --fixtures"); process.exit(2); }

const jobDir = opt("--job") || path.join(config.render.workDir, String(story.id));
const ledger = new Ledger({ path: config.live ? config.budget.ledgerPath : path.join(jobDir, "ledger.fixture.jsonl") });
const guard = createSpendGuard({ config, ledger, videoId: String(story.id) });
const provider = makeProvider({ config, guard, fixtureDir: fixtures });
const fetcher = config.live ? httpFetcher() : fixtureFetcher(JSON.parse(fs.readFileSync(path.join(fixtures, "pages.json"), "utf8")));

const result = await runReelJob({ story, jobDir, config, provider, fetcher, guard, render: !flag("--no-render"), logger: () => {} });
const { qa, report, ...rest } = result;
delete rest.props;
console.log(JSON.stringify({ ...rest, jobDir, qa: qa ? qa.checks.map((c) => ({ id: c.id, pass: c.pass, problems: c.problems })) : undefined, reportStatus: report?.status ?? report?.ok }, null, 2));
