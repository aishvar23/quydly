// Reels job orchestrator. Resumable from what is on disk in jobDir; it always
// stops at the next human gate and never approves anything itself.
//
//   gate (log-only) → research → STOP awaiting_r1
//   [human approves R1] → script/critique/revise → STOP awaiting_r2
//   [human approves R2] → narration → Remotion render → loudnorm → QA → STOP awaiting_r3
//   [human approves R3] → publisher (separate step; OFF + dry-run by default)

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runStoryGate } from "./story-gate.js";
import { runResearch } from "./research.js";
import { runScript } from "./script.js";
import { narrate } from "./narration.js";
import { buildReelProps, buildIgCaption, licenseManifest, renderReel } from "./render.js";
import { runQa, probeVideo } from "./qa.js";
import { checkReview } from "./review.js";

const execFileP = promisify(execFile);
const readJson = (dir, n) => JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"));
const has = (dir, n) => fs.existsSync(path.join(dir, n));
const writeJson = (dir, n, d) => fs.writeFileSync(path.join(dir, n), JSON.stringify(d, null, 2));

export async function runReelJob({
  story, jobDir, config, env = process.env, provider, fetcher, guard,
  offlineVoice = !config.live, render = true, run = execFileP, fetchImpl = fetch, logger = () => {},
}) {
  fs.mkdirSync(jobDir, { recursive: true });
  if (!has(jobDir, "story.json")) writeJson(jobDir, "story.json", story);

  if (!has(jobDir, "gate.json")) {
    const decision = await runStoryGate(story, { config, provider: null, logger });
    writeJson(jobDir, "gate.json", decision);
  }

  if (!has(jobDir, "backstory.json")) {
    const r = await runResearch({ story, provider, fetcher, config, jobDir });
    return { status: "awaiting_r1", r1: r.r1, report: r.report, spentUsd: guard?.spent ?? 0 };
  }
  const r1 = checkReview(jobDir, "R1");
  if (r1.status !== "approved") return { status: "awaiting_r1", review: r1, spentUsd: guard?.spent ?? 0 };

  const entities = [...(story.primary_entities || []), ...((story.primary_entities_enriched || []).map((e) => e.name))].filter(Boolean);
  if (!has(jobDir, "script.json")) {
    const s = await runScript({ jobDir, provider, config, entities });
    return { status: s.report.status === "pass" ? "awaiting_r2" : "script_quality_fail", r2: s.r2, report: s.report, spentUsd: guard?.spent ?? 0 };
  }
  const r2 = checkReview(jobDir, "R2");
  if (r2.status !== "approved") return { status: "awaiting_r2", review: r2, spentUsd: guard?.spent ?? 0 };

  const script = readJson(jobDir, "script.json");
  const facts = readJson(jobDir, "facts.json");
  const sources = readJson(jobDir, "sources.json");
  const narration = await narrate({
    script, config, env, guard, fetchImpl, offline: offlineVoice, outDir: path.join(jobDir, "narration"), run, logger,
    probeDuration: async (p) => (await probeVideo(p, { run })).durationSec,
  });
  const props = buildReelProps({ script, facts, sources, narration, config, story, jobKey: path.basename(jobDir) });
  const igCaption = buildIgCaption({ script, facts, sources, config, offline: narration.offline });
  const manifest = licenseManifest({ props, narration });
  writeJson(jobDir, "reel_props.json", props);
  fs.writeFileSync(path.join(jobDir, "ig_caption.txt"), igCaption);
  writeJson(jobDir, "license_manifest.json", manifest);
  if (!render) return { status: "props_ready", props, igCaption, spentUsd: guard?.spent ?? 0 };

  const out = await renderReel({ props, jobDir, config, narrationAudio: narration.audioPath, run, logger });
  const qa = await runQa({ videoPath: out.videoPath, props, script, facts, sources, igCaption, manifest, narration, config, run });
  writeJson(jobDir, "qa_report.json", { ...qa, videoSha256: out.sha256 });
  return { status: qa.pass ? "awaiting_r3" : "qa_failed", videoPath: out.videoPath, sha256: out.sha256, qa, igCaption, spentUsd: guard?.spent ?? 0 };
}
