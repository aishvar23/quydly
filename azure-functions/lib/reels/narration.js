// ElevenLabs narration with word timestamps + content-hash cache
// (design v2 §2.1 "Voice stack"; Robotics 101 voice/backends.py + voice/cache.py, ADR-026).
//
//   - ONE billed call per script: POST /v1/text-to-speech/{voice}/with-timestamps
//     returns the audio AND character-level alignment, so captions come from the
//     alignment of the exact script text (never from ASR).
//   - Cache key = sha256(model + voice + settings version + settings + format + text).
//     A cache hit costs $0 and makes no request; re-renders never re-bill.
//   - The call needs QUYDLY_REELS_LIVE=1 + ELEVENLABS_API_KEY + ELEVENLABS_VOICE_ID,
//     and goes through the spend guard (worst case = every character).
//   - Offline fallback for dry runs: espeak-ng (local, free) with estimated timing,
//     flagged `offline: true` so it can never be mistaken for the real narration.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { priceTts, requireLive } from "./budget.js";

const execFileP = promisify(execFile);
const ELEVEN_BASE = "https://api.elevenlabs.io/v1";

// Script → narration text, with each beat's character range (for timing).
export function narrationText(script) {
  let text = "";
  const ranges = [];
  for (const b of script.beats) {
    if (text) text += "\n\n";
    const start = text.length;
    text += String(b.narration).trim();
    ranges.push({ beatId: b.id, start, end: text.length });
  }
  return { text, ranges };
}

export function ttsCacheKey({ model, voiceId, settings, settingsVersion, outputFormat, text }) {
  const canon = JSON.stringify({ model, voiceId, settingsVersion, settings: Object.keys(settings || {}).sort().map((k) => [k, settings[k]]), outputFormat, text });
  return crypto.createHash("sha256").update(canon).digest("hex");
}

// Character alignment → words with times and their char offset in `text`.
export function alignmentToWords(alignment) {
  const ch = alignment.characters || [];
  const st = alignment.character_start_times_seconds || [];
  const en = alignment.character_end_times_seconds || [];
  const words = [];
  let cur = null;
  for (let i = 0; i < ch.length; i++) {
    if (/\s/.test(ch[i])) {
      if (cur) { words.push(cur); cur = null; }
      continue;
    }
    if (!cur) cur = { word: "", start: st[i], end: en[i], charStart: i };
    cur.word += ch[i];
    cur.end = en[i];
  }
  if (cur) words.push(cur);
  return words;
}

// Words → burned-in caption cues (1–N words, break after punctuation).
export function wordsToCaptions(words, { maxWords = 3, maxChars = 22 } = {}) {
  const cues = [];
  let group = [];
  const flush = () => {
    if (!group.length) return;
    cues.push({ start: round3(group[0].start), end: round3(group[group.length - 1].end), text: group.map((w) => w.word).join(" ") });
    group = [];
  };
  for (const w of words) {
    const nextLen = group.map((g) => g.word).join(" ").length + (group.length ? 1 : 0) + w.word.length;
    if (group.length && (group.length >= maxWords || nextLen > maxChars)) flush();
    group.push(w);
    if (/[.,!?;:"”]$/.test(w.word)) flush();
  }
  flush();
  // Hold each cue until the next one starts when the gap is short (no flicker).
  for (let i = 0; i < cues.length - 1; i++) if (cues[i + 1].start - cues[i].end < 0.35) cues[i].end = cues[i + 1].start;
  return cues;
}
const round3 = (x) => Math.round(x * 1000) / 1000;

export function beatTimings(words, ranges) {
  return ranges.map((r) => {
    const ws = words.filter((w) => w.charStart >= r.start && w.charStart < r.end);
    return { beatId: r.beatId, start: ws.length ? ws[0].start : null, end: ws.length ? ws[ws.length - 1].end : null, words: ws.length };
  });
}

// Uniform timing estimate for audio without alignment (offline fallback).
export function estimatedAlignment(text, durationSec) {
  const n = text.length || 1;
  const per = durationSec / n;
  return {
    characters: [...text],
    character_start_times_seconds: [...text].map((_, i) => round3(i * per)),
    character_end_times_seconds: [...text].map((_, i) => round3((i + 1) * per)),
  };
}

function cachePaths(cacheDir, key) {
  return { audio: path.join(cacheDir, `${key}.mp3`), meta: path.join(cacheDir, `${key}.json`) };
}

export async function synthesizeElevenLabs({ text, config, env = process.env, guard, fetchImpl = fetch, cacheDir = config.narration.cacheDir, logger = () => {} }) {
  const n = config.narration;
  const voiceId = n.voiceId;
  const key = ttsCacheKey({ model: n.model, voiceId, settings: n.settings, settingsVersion: n.settingsVersion, outputFormat: n.outputFormat, text });
  const cp = cachePaths(cacheDir, key);
  if (fs.existsSync(cp.audio) && fs.existsSync(cp.meta)) {
    const meta = JSON.parse(fs.readFileSync(cp.meta, "utf8"));
    logger(JSON.stringify({ event: "tts_cache_hit", key, characters: text.length }));
    return { audioPath: cp.audio, alignment: meta.alignment, cacheKey: key, cached: true, offline: false, usd: 0, model: n.model, voiceId };
  }

  const apiKey = requireLive(config, env, "ELEVENLABS_API_KEY");
  if (!voiceId) throw new Error("narration refused: ELEVENLABS_VOICE_ID is not set");
  const worst = priceTts(n.model, text.length);
  guard.before("narration", worst);

  const url = `${ELEVEN_BASE}/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=${encodeURIComponent(n.outputFormat)}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "xi-api-key": apiKey },
    body: JSON.stringify({ text, model_id: n.model, voice_settings: n.settings, seed: n.seed }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    guard.after("narration", { provider: "elevenlabs", model: n.model, characters: 0, failed: true, usd: 0 });
    throw new Error(`ElevenLabs HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  if (!data?.audio_base64 || !data?.alignment) throw new Error("ElevenLabs response missing audio_base64 or alignment");
  guard.after("narration", { provider: "elevenlabs", model: n.model, characters: text.length, usd: worst });

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cp.audio, Buffer.from(data.audio_base64, "base64"));
  fs.writeFileSync(cp.meta, JSON.stringify({ key, model: n.model, voiceId, settingsVersion: n.settingsVersion, characters: text.length, alignment: data.alignment }));
  return { audioPath: cp.audio, alignment: data.alignment, cacheKey: key, cached: false, offline: false, usd: worst, model: n.model, voiceId };
}

// Offline fallback (dry runs only): espeak-ng → wav, estimated timing.
export async function synthesizeOffline({ text, outDir, run = execFileP, probeDuration }) {
  fs.mkdirSync(outDir, { recursive: true });
  const wav = path.join(outDir, "narration.offline.wav");
  await run("espeak-ng", ["-v", "en-us", "-s", "165", "-w", wav, text.replace(/\n+/g, " ")]);
  const dur = await probeDuration(wav);
  return { audioPath: wav, alignment: estimatedAlignment(text, dur), cacheKey: null, cached: false, offline: true, usd: 0, model: "espeak-ng", voiceId: "espeak-ng/en-us" };
}

// Full narration step: audio + words + captions + beat timings.
export async function narrate({ script, config, env = process.env, guard, fetchImpl = fetch, offline = false, outDir, run, probeDuration, logger }) {
  const { text, ranges } = narrationText(script);
  const tts = offline
    ? await synthesizeOffline({ text, outDir, run, probeDuration })
    : await synthesizeElevenLabs({ text, config, env, guard, fetchImpl, logger });
  const words = alignmentToWords(tts.alignment);
  const captions = wordsToCaptions(words, { maxWords: config.narration.captionMaxWords, maxChars: config.narration.captionMaxChars });
  const timings = beatTimings(words, ranges);
  const durationSec = words.length ? words[words.length - 1].end : 0;
  const doc = { text, ...tts, words, captions, timings, durationSec };
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    const rest = Object.fromEntries(Object.entries(doc).filter(([k]) => k !== "alignment"));
    fs.writeFileSync(path.join(outDir, "narration.json"), JSON.stringify(rest, null, 2));
  }
  return doc;
}
