#!/usr/bin/env node
// Reels Remotion props, render command, IG caption, and automated QA. Mocked
// render/ffmpeg runner, no network. Usage: node --test test/reels-render-qa.test.js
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
import { narrationText, alignmentToWords, wordsToCaptions, beatTimings, estimatedAlignment } from "../lib/reels/narration.js";
import { buildReelProps, buildIgCaption, licenseManifest, renderReel, captionBoxFor } from "../lib/reels/render.js";
import { runQa, captionSafeAreaCheck } from "../lib/reels/qa.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "reels", "lakeview");
const read = (n) => JSON.parse(fs.readFileSync(path.join(FIX, n), "utf8"));

async function setup({ offline = false } = {}) {
  const cfg = reelsConfig({});
  const guard = createSpendGuard({ config: cfg, ledger: new Ledger(), videoId: "lakeview" });
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "reels-render-"));
  const r = await runResearch({ story: read("story.json"), provider: new FixtureProvider({ dir: FIX, guard }), fetcher: fixtureFetcher(read("pages.json")), config: cfg, jobDir });
  const script = read("revise.1.json");
  const { text, ranges } = narrationText(script);
  const words = alignmentToWords(estimatedAlignment(text, 70));
  const narration = { words, captions: wordsToCaptions(words), timings: beatTimings(words, ranges), durationSec: 70, offline, model: offline ? "espeak-ng" : "eleven_v4", voiceId: "voice123" };
  const props = buildReelProps({ script, facts: r.facts, sources: r.sources, narration, config: cfg, story: read("story.json"), jobKey: "lakeview" });
  const igCaption = buildIgCaption({ script, facts: r.facts, sources: r.sources, config: cfg, offline });
  const manifest = licenseManifest({ props, narration });
  return { cfg, config: cfg, jobDir, script, facts: r.facts, sources: r.sources, narration, props, igCaption, manifest };
}

const GOOD_PROBE = { width: 1080, height: 1920, videoCodec: "h264", pixFmt: "yuv420p", audioCodec: "aac", durationSec: 71.2 };
const GOOD_LOUD = { integratedLufs: -14.2, truePeakDbtp: -1.6 };

test("props: existing Remotion modules, timed to narration, illustration labelled, sources line", async () => {
  const s = await setup();
  assert.deepEqual(s.props.modules.map((m) => m.componentType), ["HookStrap", "NumberCard", "HookStrap", "QuoteCard", "TimelineCard", "OutroLockup"]);
  assert.equal(s.props.modules[0].startSec, 0);
  for (let i = 1; i < s.props.modules.length; i++) {
    const prev = s.props.modules[i - 1];
    assert.ok(Math.abs(prev.startSec + prev.durationSec - s.props.modules[i].startSec) < 0.01, "modules are contiguous");
  }
  assert.deepEqual(s.props.labels.map((l) => l.text), ["Illustration"]);
  assert.match(s.props.sourcesLine, /^Sources: .*Reuters/);
  assert.match(s.props.modules[1].data.sourceCitation, /\S/);
});

test("props: a beat asking for generative footage is refused", async () => {
  const s = await setup();
  const script = structuredClone(s.script);
  script.beats[2].visual = { type: "ai_video", prompt: "abstract" };
  assert.throws(() => buildReelProps({ script, facts: s.facts, sources: s.sources, narration: s.narration, config: s.cfg, jobKey: "x" }), /no generator is wired in/);
});

test("IG caption: hook, Sources block, synthetic-voice disclosure, illustration note, ≤ 2200 chars", async () => {
  const s = await setup();
  assert.match(s.igCaption, /^Lakeview's rail line/);
  assert.match(s.igCaption, /\nSources: .+/);
  assert.match(s.igCaption, /AI-generated voice/);
  assert.match(s.igCaption, /illustrations, not footage/);
  assert.ok(s.igCaption.length <= 2200);
});

test("renderReel: runs remotion NewsReel with props + public dir, then two-pass loudnorm", async () => {
  const s = await setup();
  const audio = path.join(s.jobDir, "n.mp3");
  fs.writeFileSync(audio, "fake");
  const calls = [];
  const run = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (args.includes("null")) return { stdout: "", stderr: '{ "input_i" : "-20.1", "input_tp" : "-4.0", "input_lra" : "3.0", "input_thresh" : "-30.5", "target_offset" : "0.1" }' };
    // remotion: output is the 5th arg (remotion render <entry> <comp> <out>); ffmpeg: last arg.
    fs.writeFileSync(cmd === "npx" ? args[4] : args[args.length - 1], "mp4-bytes");
    return { stdout: "", stderr: "" };
  };
  const out = await renderReel({ props: s.props, jobDir: s.jobDir, config: s.cfg, narrationAudio: audio, run });
  assert.equal(calls[0].cmd, "npx");
  assert.deepEqual(calls[0].args.slice(0, 4), ["remotion", "render", "src/render/Root.tsx", "NewsReel"]);
  assert.ok(calls[0].args.some((a) => a.startsWith("--props=")) && calls[0].args.includes("--codec=h264"));
  assert.match(calls[0].opts.cwd, /video-pipeline-v2$/);
  assert.match(calls[2].args.join(" "), /measured_I=-20.1/);
  assert.match(out.sha256, /^[0-9a-f]{64}$/);
  const written = JSON.parse(fs.readFileSync(out.propsPath, "utf8"));
  assert.equal(written.audioSrc, "narration.mp3");
});

test("QA passes a good reel", async () => {
  const s = await setup();
  const r = await runQa({ ...s, videoPath: "x", probe: GOOD_PROBE, loudness: GOOD_LOUD });
  assert.equal(r.pass, true, JSON.stringify(r.checks.filter((c) => !c.pass)));
  assert.deepEqual(r.checks.map((c) => c.id), ["final.duration", "final.aspect_9x16", "final.codec", "audio.loudness", "captions.safe_area", "sources.attached", "ai.labels", "assets.licenses", "narration.real_voice"]);
});

test("QA fails: wrong aspect, too long, loud, offline voice, missing sources, missing label", async () => {
  const s = await setup({ offline: true });
  const props = { ...s.props, labels: [], sourcesLine: "" };
  const r = await runQa({ ...s, props, igCaption: s.igCaption.replace(/Sources:.*\n/, ""), videoPath: "x", probe: { ...GOOD_PROBE, width: 1920, height: 1080, durationSec: 120 }, loudness: { integratedLufs: -9, truePeakDbtp: 0.2 } });
  const failed = Object.fromEntries(r.checks.filter((c) => !c.pass).map((c) => [c.id, c.problems.join("; ")]));
  assert.equal(r.pass, false);
  for (const id of ["final.duration", "final.aspect_9x16", "audio.loudness", "sources.attached", "ai.labels", "narration.real_voice"]) assert.ok(failed[id], id);
});

test("caption safe area: box inside IG UI zones; long cue and late cue flagged", () => {
  const cfg = reelsConfig({});
  const box = captionBoxFor(cfg);
  assert.ok(box.top >= cfg.qa.safeArea.top && box.top + box.height <= 1920 - cfg.qa.safeArea.bottom);
  const props = { captionBox: { ...box, top: 1700 }, captions: [{ start: 0, end: 1, text: "ok" }, { start: 1, end: 99, text: "this caption is far far far far far far too long to fit in two lines of the box" }] };
  const p = captionSafeAreaCheck(props, cfg, 70).join("\n");
  assert.match(p, /bottom UI zone/);
  assert.match(p, /needs \d+ lines/);
  assert.match(p, /ends after the video/);
});
