// Automated QA on the rendered reel (design v1 §6.1 + v2 §2.2.8, IG Reels).
// Deterministic only (ffprobe/ffmpeg + the props the render used). Any failed
// check blocks publishing; the human reviewer sees the full report.
//
//   final.duration        45–90 s (config)            final.aspect_9x16    1080×1920
//   final.codec           H.264 yuv420p + AAC          audio.loudness       −14 ±1 LUFS, TP ≤ −1 dBTP
//   captions.safe_area    caption box inside the IG Reels safe area, every cue fits, timed inside the video
//   sources.attached      ≥ 2 cited allowlisted sources, all script claims verified, Sources block in
//                         the IG caption and on screen
//   ai.labels             every illustrative / AI shot carries its on-screen label; disclosures in caption
//   assets.licenses       a provenance row for every shot and the narration
//   narration.real_voice  the offline dry-run voice can never be published

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ffmpegPath, ffprobePath, parseLoudnormJson } from "./render.js";
import { requiredLabel, isGenerative } from "./visual-policy.js";

const execFileP = promisify(execFile);

export async function probeVideo(videoPath, { run = execFileP } = {}) {
  const r = await run(ffprobePath(), ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", videoPath], { maxBuffer: 8 * 1024 * 1024 });
  const j = JSON.parse(r.stdout);
  const v = j.streams.find((s) => s.codec_type === "video") || {};
  const a = j.streams.find((s) => s.codec_type === "audio") || null;
  return { width: v.width, height: v.height, videoCodec: v.codec_name, pixFmt: v.pix_fmt, audioCodec: a?.codec_name || null, durationSec: Number(j.format?.duration) };
}

export async function measureLoudness(videoPath, { run = execFileP } = {}) {
  const r = await run(ffmpegPath(), ["-hide_banner", "-nostats", "-i", videoPath, "-af", "loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-"], { maxBuffer: 16 * 1024 * 1024 });
  const m = parseLoudnormJson(r.stderr);
  return { integratedLufs: Number(m.input_i), truePeakDbtp: Number(m.input_tp) };
}

// Rough text width: average glyph ≈ 0.56 em for a bold sans at this size.
function linesNeeded(text, fontSize, widthPx) {
  const charsPerLine = Math.max(1, Math.floor((widthPx - 44) / (fontSize * 0.56)));
  return Math.ceil(String(text).length / charsPerLine);
}

export function captionSafeAreaCheck(props, config, durationSec) {
  const sa = config.qa.safeArea, b = props.captionBox;
  const problems = [];
  const bottomEdge = b.top + b.height;
  if (b.top < sa.top) problems.push(`caption box top ${b.top}px is inside the top UI zone (${sa.top}px)`);
  if (bottomEdge > sa.height - sa.bottom) problems.push(`caption box bottom ${bottomEdge}px is inside the bottom UI zone (> ${sa.height - sa.bottom}px)`);
  if (b.left < sa.left) problems.push(`caption box left ${b.left}px < safe ${sa.left}px`);
  if (b.right < sa.right) problems.push(`caption box right margin ${b.right}px < safe ${sa.right}px`);
  const width = sa.width - b.left - b.right;
  const lineH = b.fontSize * 1.18;
  for (const c of props.captions) {
    const lines = linesNeeded(c.text, b.fontSize, width);
    if (lines > b.maxLines || lines * lineH + 20 > b.height) problems.push(`caption "${c.text}" needs ${lines} lines (max ${b.maxLines})`);
    if (c.end > durationSec + 0.05) problems.push(`caption "${c.text}" ends after the video (${c.end}s > ${durationSec}s)`);
  }
  if (!props.captions.length) problems.push("no captions");
  return problems;
}

export function sourcesCheck({ script, facts, sources, props, igCaption, config }) {
  const problems = [];
  const byClaim = Object.fromEntries(facts.claims.map((c) => [c.claimId, c]));
  for (const b of script.beats) for (const id of b.claimIds || []) if (byClaim[id]?.status !== "verified") problems.push(`beat ${b.id} cites ${id} (${byClaim[id]?.status || "unknown"})`);
  const cited = new Set(script.beats.flatMap((b) => (b.claimIds || []).flatMap((id) => (byClaim[id]?.support || []).map((s) => s.sourceId))));
  const used = sources.sources.filter((s) => cited.has(s.sourceId));
  if (used.length < config.qa.minSources) problems.push(`only ${used.length} cited source(s) (min ${config.qa.minSources})`);
  if (!/^Sources: .+/m.test(igCaption || "")) problems.push("IG caption has no Sources block");
  if (!props.sourcesLine) problems.push("no on-screen sources line");
  return problems;
}

export function aiLabelCheck({ script, props, igCaption, config, offline }) {
  const problems = [];
  script.beats.forEach((b, i) => {
    const want = requiredLabel(b.visual, config);
    if (!want) return;
    const m = props.modules[i];
    const has = props.labels.some((l) => l.text === want && l.startSec <= m.startSec + 1e-6 && l.endSec >= m.startSec + m.durationSec - 1e-6);
    if (!has) problems.push(`beat ${b.id} needs a persistent "${want}" label`);
  });
  if (script.beats.some((b) => isGenerative(b.visual)) && !igCaption.includes(config.visuals.aiDisclosureLine)) problems.push("AI visuals present but the caption lacks the AI disclosure line");
  if (!offline && !igCaption.includes(config.visuals.voiceDisclosureLine)) problems.push("caption lacks the synthetic-voice disclosure line");
  return problems;
}

export async function runQa({ videoPath, props, script, facts, sources, igCaption, manifest, narration, config, run = execFileP, probe = null, loudness = null }) {
  const p = probe || (await probeVideo(videoPath, { run }));
  const l = loudness || (await measureLoudness(videoPath, { run }));
  const q = config.qa;
  const checks = [];
  const add = (id, problems, detail = {}) => checks.push({ id, pass: problems.length === 0, problems, ...detail });

  add("final.duration", p.durationSec >= q.minDurationSec && p.durationSec <= q.maxDurationSec ? [] : [`duration ${p.durationSec}s outside ${q.minDurationSec}–${q.maxDurationSec}s`], { value: p.durationSec });
  add("final.aspect_9x16", p.width === q.width && p.height === q.height ? [] : [`frame ${p.width}×${p.height}, need ${q.width}×${q.height} (9:16)`], { value: `${p.width}x${p.height}` });
  add("final.codec", p.videoCodec === "h264" && p.pixFmt === "yuv420p" && p.audioCodec === "aac" ? [] : [`codec ${p.videoCodec}/${p.pixFmt}/${p.audioCodec}, need h264/yuv420p/aac`]);
  const lp = [];
  if (!(Math.abs(l.integratedLufs - q.loudnessTargetLufs) <= q.loudnessToleranceLu)) lp.push(`integrated ${l.integratedLufs} LUFS, need ${q.loudnessTargetLufs} ±${q.loudnessToleranceLu}`);
  if (!(l.truePeakDbtp <= q.truePeakMaxDbtp)) lp.push(`true peak ${l.truePeakDbtp} dBTP > ${q.truePeakMaxDbtp}`);
  add("audio.loudness", lp, { value: l });
  add("captions.safe_area", captionSafeAreaCheck(props, config, p.durationSec));
  add("sources.attached", sourcesCheck({ script, facts, sources, props, igCaption, config }));
  add("ai.labels", aiLabelCheck({ script, props, igCaption, config, offline: narration.offline }));
  const missing = props.modules.filter((m) => !manifest.rows.some((r) => r.shot === m.moduleId && r.license));
  add("assets.licenses", [...missing.map((m) => `shot ${m.moduleId} has no provenance row`), ...(manifest.rows.some((r) => r.shot === "narration") ? [] : ["narration has no provenance row"])]);
  add("narration.real_voice", narration.offline ? ["offline dry-run voice (espeak-ng) — re-narrate with ElevenLabs before publishing"] : []);
  return { pass: checks.every((c) => c.pass), checks, probe: p, loudness: l };
}
