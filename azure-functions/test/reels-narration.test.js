#!/usr/bin/env node
// Reels narration: ElevenLabs with-timestamps (mocked fetch), cache by content hash,
// captions from alignment, spend guard. No network. Usage: node --test test/reels-narration.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { reelsConfig } from "../lib/reels/config.js";
import { Ledger, createSpendGuard } from "../lib/reels/budget.js";
import { narrate, narrationText, ttsCacheKey, alignmentToWords, wordsToCaptions, estimatedAlignment } from "../lib/reels/narration.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "reels", "lakeview");
const SCRIPT = JSON.parse(fs.readFileSync(path.join(FIX, "revise.1.json"), "utf8"));

function fakeEleven() {
  const f = async (url, opts) => {
    f.calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    const text = JSON.parse(opts.body).text;
    return { ok: true, json: async () => ({ audio_base64: Buffer.from("ID3-fake-mp3").toString("base64"), alignment: estimatedAlignment(text, text.split(/\s+/).length / 2.6) }) };
  };
  f.calls = [];
  return f;
}

const liveCfg = (dir, extra = {}) => {
  const c = reelsConfig({ QUYDLY_REELS_LIVE: "1", ELEVENLABS_VOICE_ID: "voice123", REELS_TTS_CACHE_DIR: dir, ...extra });
  return c;
};

test("one billed with-timestamps call, then a $0 cache hit with no request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reels-tts-"));
  const cfg = liveCfg(dir);
  const ledger = new Ledger();
  const guard = createSpendGuard({ config: cfg, ledger, videoId: "v" });
  const fetchImpl = fakeEleven();
  const env = { ELEVENLABS_API_KEY: "xi-test" };
  const a = await narrate({ script: SCRIPT, config: cfg, env, guard, fetchImpl });
  assert.equal(fetchImpl.calls.length, 1);
  assert.match(fetchImpl.calls[0].url, /\/v1\/text-to-speech\/voice123\/with-timestamps\?output_format=mp3_44100_192/);
  assert.equal(fetchImpl.calls[0].body.model_id, "eleven_v4");
  assert.equal(fetchImpl.calls[0].headers["xi-api-key"], "xi-test");
  assert.equal(a.cached, false);
  assert.ok(a.usd > 0 && a.usd < 0.2);
  assert.equal(ledger.records()[0].provider, "elevenlabs");
  const b = await narrate({ script: SCRIPT, config: cfg, env, guard, fetchImpl });
  assert.equal(fetchImpl.calls.length, 1, "cache hit makes no request");
  assert.equal(b.cached, true);
  assert.equal(b.usd, 0);
  assert.equal(b.cacheKey, a.cacheKey);
  assert.ok(!fs.readFileSync(path.join(dir, `${a.cacheKey}.json`), "utf8").includes("xi-test"), "key never cached");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("cache key changes with text, voice, model or settings", () => {
  const base = { model: "eleven_v4", voiceId: "v", settings: { stability: 0.45, similarity_boost: 0.8 }, settingsVersion: "news-v1", outputFormat: "mp3_44100_192", text: "Hello." };
  const k = ttsCacheKey(base);
  assert.equal(k, ttsCacheKey({ ...base, settings: { similarity_boost: 0.8, stability: 0.45 } }));
  for (const d of [{ text: "Hello!" }, { voiceId: "w" }, { model: "eleven_multilingual_v2" }, { settings: { stability: 0.5, similarity_boost: 0.8 } }]) {
    assert.notEqual(k, ttsCacheKey({ ...base, ...d }));
  }
});

test("refuses offline / without voice id / over the cap — before any request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reels-tts-"));
  const fetchImpl = fakeEleven();
  const off = reelsConfig({ ELEVENLABS_VOICE_ID: "v", REELS_TTS_CACHE_DIR: dir });
  await assert.rejects(narrate({ script: SCRIPT, config: off, env: { ELEVENLABS_API_KEY: "k" }, guard: createSpendGuard({ config: off, ledger: new Ledger(), videoId: "a" }), fetchImpl }), /QUYDLY_REELS_LIVE/);
  const noVoice = reelsConfig({ QUYDLY_REELS_LIVE: "1", REELS_TTS_CACHE_DIR: dir });
  await assert.rejects(narrate({ script: SCRIPT, config: noVoice, env: { ELEVENLABS_API_KEY: "k" }, guard: createSpendGuard({ config: noVoice, ledger: new Ledger(), videoId: "b" }), fetchImpl }), /ELEVENLABS_VOICE_ID/);
  const tiny = liveCfg(dir, { REELS_MAX_USD_PER_VIDEO: "0.01" });
  await assert.rejects(narrate({ script: SCRIPT, config: tiny, env: { ELEVENLABS_API_KEY: "k" }, guard: createSpendGuard({ config: tiny, ledger: new Ledger(), videoId: "c" }), fetchImpl }), /per-video cap/);
  assert.equal(fetchImpl.calls.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("alignment → words → 1–3 word captions; beat timings cover every beat", async () => {
  const { text, ranges } = narrationText(SCRIPT);
  assert.equal(ranges.length, SCRIPT.beats.length);
  const words = alignmentToWords(estimatedAlignment(text, 70));
  assert.equal(words.length, text.split(/\s+/).length);
  const cues = wordsToCaptions(words, { maxWords: 3, maxChars: 22 });
  assert.ok(cues.every((c) => c.text.split(" ").length <= 3));
  assert.ok(cues.every((c, i) => i === 0 || c.start >= cues[i - 1].start));
  assert.equal(cues.map((c) => c.text).join(" "), words.map((w) => w.word).join(" "), "captions are the script text, verbatim");
});
