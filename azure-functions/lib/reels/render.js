// Remotion rendering for reels (design v2 §2.2.4 option A: reuse Quydly's
// existing Remotion modules in video-pipeline-v2, 9:16 1080×1920 @ 30 fps).
//
//   buildReelProps()  script + narration timings → NewsReel props (modules timed
//                     to the narration: a graphic starts at the first word of its
//                     beat and ends where the next beat starts)
//   renderReel()      npx remotion render … NewsReel → ffmpeg two-pass loudnorm to
//                     −14 LUFS / −1.5 dBTP, H.264 CRF 18 yuv420p (tv range), AAC 48 kHz,
//                     +faststart → final.mp4
//   buildIgCaption()  caption + Sources block + AI disclosures + hashtags
//
// No generative footage: a beat that asks for one is refused here even if the
// policy flag is on, because no generator is wired in.

import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { CODE_DRAWN, isGenerative, requiredLabel } from "./visual-policy.js";
import { sha256File } from "./review.js";

const execFileP = promisify(execFile);
const require = createRequire(import.meta.url);

export function ffmpegPath() {
  try { return require("ffmpeg-static"); } catch { return "ffmpeg"; }
}
export function ffprobePath() {
  try { return require("ffprobe-static").path; } catch { return "ffprobe"; }
}

const ACCENTS = { legal_scandal: "#E84D5B", geopolitics_world: "#42A5F5", finance_markets: "#21C7A8", policy: "#9C7CFF", tech_cyber: "#B5E853", general: "#F2F2F2" };

// Caption box inside the IG safe area: lower-middle band, above the IG caption/UI zone.
export function captionBoxFor(config) {
  const sa = config.qa.safeArea;
  const height = 150;
  return { top: sa.height - sa.bottom - height - 46, left: sa.left + 16, right: sa.right + 16, height, fontSize: 46, maxLines: 2 };
}

function citedSources(script, facts, sources) {
  const byClaim = Object.fromEntries(facts.claims.map((c) => [c.claimId, c]));
  const bySource = Object.fromEntries(sources.sources.map((s) => [s.sourceId, s]));
  const ids = new Set();
  for (const b of script.beats) for (const cid of b.claimIds || []) for (const s of byClaim[cid]?.support || []) ids.add(s.sourceId);
  // Reference-tier sources (Wikipedia, tier D) never count, so they are never credited either.
  return [...ids].map((id) => bySource[id]).filter((s) => s && "ABC".includes(s.tier));
}
// Prefer a human publisher name; a bare domain falls back to the allowlist group (e.g. "AP").
export const publisherName = (s) => (s.publisher && !/^[\w-]+(\.[\w-]+)+$/.test(s.publisher) ? s.publisher : s.publisherGroup || new URL(s.url).hostname);

export function buildReelProps({ script, facts, sources, narration, config, story = {}, jobKey, audioSrc = "narration.mp3" }) {
  const gen = script.beats.filter((b) => isGenerative(b.visual));
  if (gen.length) throw new Error(`render refused: ${gen.length} beat(s) ask for generative AI footage, and no generator is wired in`);
  const timing = Object.fromEntries(narration.timings.map((t) => [t.beatId, t]));
  const total = Math.round((narration.durationSec + 1.2) * 100) / 100;
  const byClaim = Object.fromEntries(facts.claims.map((c) => [c.claimId, c]));
  const bySource = Object.fromEntries(sources.sources.map((s) => [s.sourceId, s]));

  const modules = [];
  const labels = [];
  script.beats.forEach((b, i) => {
    const start = i === 0 ? 0 : (timing[b.id]?.start ?? 0);
    const next = script.beats[i + 1];
    const end = next ? (timing[next.id]?.start ?? total) : total;
    const beatSources = [...new Set((b.claimIds || []).flatMap((c) => (byClaim[c]?.support || []).map((s) => s.sourceId)))].map((id) => bySource[id]).filter((s) => s && "ABC".includes(s.tier));
    const componentType = CODE_DRAWN[b.visual.type];
    modules.push({
      moduleId: i + 1,
      role: b.purpose,
      componentType,
      startSec: Math.round(start * 1000) / 1000,
      durationSec: Math.max(0.5, Math.round((end - start) * 1000) / 1000),
      overlayText: b.visual.data?.headline || b.visual.data?.title || "",
      narration: b.narration,
      assetClass: "graphic",
      data: { sourceLabel: "Source", sourceCitation: beatSources.slice(0, 2).map(publisherName).join(" · "), ...(b.visual.data || {}) },
      asset: { kind: "graphic", src: null, safetyClass: "graphic" },
    });
    const label = requiredLabel(b.visual, config);
    if (label) labels.push({ startSec: modules[i].startSec, endSec: modules[i].startSec + modules[i].durationSec, text: label });
  });

  const cited = citedSources(script, facts, sources);
  const closeStart = modules[modules.length - 1]?.startSec ?? 0;
  const box = captionBoxFor(config);
  return {
    storyType: story.story_type || "general",
    accentColor: ACCENTS[story.story_type] || ACCENTS.general,
    totalDurationSec: total,
    fps: config.render.fps,
    audioSrc,
    musicSrc: null,
    brandName: "QUYDLY",
    jobKey,
    modules,
    subtitles: [],
    captions: narration.captions,
    captionBox: box,
    labels,
    labelBox: { top: config.qa.safeArea.top + 70, left: config.qa.safeArea.left + 16 },
    sourcesLine: cited.length ? `Sources: ${[...new Set(cited.map(publisherName))].join(", ")}` : "",
    sourcesLineFromSec: closeStart,
    evidenceSources: cited.map((s) => ({ id: s.sourceId, title: s.title, issuer: publisherName(s), url: s.url, date: s.publishedAt })),
  };
}

export function buildIgCaption({ script, facts, sources, config, offline = false }) {
  const cited = citedSources(script, facts, sources);
  const names = [...new Set(cited.map(publisherName))];
  const hasAiVisual = script.beats.some((b) => isGenerative(b.visual));
  const lines = [String(script.caption || "").trim(), "", `Sources: ${names.join(", ")}`, ""];
  if (!offline) lines.push(config.visuals.voiceDisclosureLine);
  if (hasAiVisual) lines.push(config.visuals.aiDisclosureLine);
  if (script.beats.some((b) => b.visual?.type === "illustration")) lines.push("Diagrams are illustrations, not footage.");
  const tags = (script.hashtags || []).filter((h) => /^#\w+$/.test(h)).slice(0, 5);
  if (tags.length) lines.push("", tags.join(" "));
  const caption = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (caption.length > 2200) throw new Error(`IG caption is ${caption.length} chars (max 2200)`);
  return caption;
}

// Licence/provenance manifest: a row for every shot and the narration.
export function licenseManifest({ props, narration }) {
  const rows = props.modules.map((m) => ({ shot: m.moduleId, component: m.componentType, kind: "code-drawn graphic", license: "Quydly original (generated in code from verified claims)", sourceUrl: null }));
  rows.push({ shot: "narration", kind: "voice", provider: narration.offline ? "espeak-ng (offline dry-run voice)" : "ElevenLabs", model: narration.model, voiceId: narration.voiceId, license: narration.offline ? "local TTS, dry-run only" : "ElevenLabs paid plan, commercial use" });
  return { rows, music: [], sfx: [] };
}

// Render + loudness-normalise. `run(cmd, args, opts)` is injectable (tests).
export async function renderReel({ props, jobDir, config, narrationAudio, run = execFileP, logger = () => {} }) {
  const outDir = path.join(jobDir, "render");
  const pub = path.join(outDir, "public");
  fs.mkdirSync(pub, { recursive: true });
  const ext = path.extname(narrationAudio) || ".mp3";
  const audioName = `narration${ext}`;
  fs.copyFileSync(narrationAudio, path.join(pub, audioName));
  const propsPath = path.join(outDir, "props.json");
  fs.writeFileSync(propsPath, JSON.stringify({ ...props, audioSrc: audioName }, null, 2));
  const raw = path.join(outDir, "raw.mp4");
  const remotionDir = path.resolve(config.render.remotionDir);
  await run("npx", ["remotion", "render", config.render.entry, config.render.composition, raw,
    `--props=${propsPath}`, `--public-dir=${pub}`, "--codec=h264", "--audio-codec=aac", "--pixel-format=yuv420p", "--concurrency=2"],
  { cwd: remotionDir, maxBuffer: 64 * 1024 * 1024 });
  logger(JSON.stringify({ event: "reel_rendered", raw }));

  const final = path.join(outDir, "final.mp4");
  await normalizeLoudness({ input: raw, output: final, config, run });
  return { videoPath: final, sha256: sha256File(final), propsPath };
}

export function parseLoudnormJson(stderr) {
  const m = String(stderr).match(/\{[^{}]*"input_i"[^{}]*\}/s);
  if (!m) throw new Error("loudnorm: no JSON in ffmpeg output");
  return JSON.parse(m[0]);
}

export async function normalizeLoudness({ input, output, config, run = execFileP }) {
  const I = config.qa.loudnessTargetLufs, TP = config.qa.truePeakMaxDbtp - 1.0;
  const ff = ffmpegPath();
  const p1 = await run(ff, ["-hide_banner", "-nostats", "-i", input, "-af", `loudnorm=I=${I}:TP=${TP}:LRA=11:print_format=json`, "-f", "null", "-"], { maxBuffer: 16 * 1024 * 1024 });
  const m = parseLoudnormJson(p1.stderr);
  const af = `loudnorm=I=${I}:TP=${TP}:LRA=11:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
  await run(ff, ["-hide_banner", "-y", "-i", input, "-af", af, "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-color_range", "tv", "-r", String(config.render.fps), "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-movflags", "+faststart", output], { maxBuffer: 16 * 1024 * 1024 });
  return output;
}
