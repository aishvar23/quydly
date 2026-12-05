// Script → critique → revise loop + deterministic gates → R2 (design v1 §2.3–2.5,
// Robotics 101 script/critique/revise stages and gates.py, adapted for news).
//
// Requires an APPROVED R1 (backstory). Stops at R2 for a human.
// Deterministic gates (blocking):
//   - every beat cites claims, and every cited claim is VERIFIED (2 independent sources)
//   - every spoken number appears in a cited claim (no invented or rounded-up numbers)
//   - every quote is verbatim from a cited claim
//   - banned phrases (AI tells, clickbait), hook ≤ N words, beat order hook…close
//   - duration in range at the configured words/second
//   - visual policy (visual-policy.js)
// Warnings: reading grade above the target.
// Rubric: two critics; every item's mean ≥ rubricMinEach and overall mean ≥ rubricMinMean.

import fs from "node:fs";
import path from "node:path";
import { SYSTEM_NEWS, scriptPrompt, critiquePrompt, revisePrompt, RUBRIC } from "./prompts.js";
import { checkReview, writePacket } from "./review.js";
import { visualProblems } from "./visual-policy.js";
import { normWords } from "./independence.js";

export const BANNED_PHRASES = [
  "in a shocking turn", "shocking", "game-changer", "game changer", "in today's news", "you won't believe",
  "little did", "stay tuned", "let's dive", "dive into", "buckle up", "it's worth noting", "in conclusion",
  "smash that", "like and subscribe", "breaking:", "the internet is losing it",
];

const MAGNITUDE = "(?:billion|million|trillion|thousand|percent|per cent|%)";
const NUM_RE = new RegExp(`\\d[\\d,]*(?:\\.\\d+)?(?:-\\d+)?(?:\\s?${MAGNITUDE})?`, "gi");

export function numberTokens(text) {
  return (String(text).match(NUM_RE) || []).map((t) => t.toLowerCase().replace(/,/g, "").replace(/\s?%/, " percent").replace("per cent", "percent").trim());
}
const normForNumbers = (s) => String(s).toLowerCase().replace(/,/g, "").replace(/\s?%/g, " percent").replace(/per cent/g, "percent");

export function quotesIn(text) {
  return [...String(text).matchAll(/["“]([^"”]{4,})["”]/g)].map((m) => m[1].trim());
}

export const wordCount = (script) => script.beats.reduce((n, b) => n + normWords(b.narration).length, 0);

function syllables(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return 0;
  const m = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").replace(/^y/, "").match(/[aeiouy]{1,2}/g);
  return Math.max(1, m ? m.length : 1);
}
export function readingGrade(text) {
  const sentences = Math.max(1, (String(text).match(/[.!?]+/g) || []).length);
  const words = String(text).split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  const syl = words.reduce((n, w) => n + syllables(w), 0);
  return Math.round((0.39 * (words.length / sentences) + 11.8 * (syl / words.length) - 15.59) * 10) / 10;
}

export function scriptGates(script, facts, { config, entities = [] }) {
  const cfg = config.script;
  const byId = Object.fromEntries(facts.claims.map((c) => [c.claimId, c]));
  const problems = [], warnings = [];
  const beats = script.beats || [];
  if (!beats.length) problems.push("script has no beats");
  if (beats.length && beats[0].purpose !== "hook") problems.push("first beat must be the hook");
  if (beats.length && beats[beats.length - 1].purpose !== "close") problems.push("last beat must be the close");

  for (const b of beats) {
    const where = `beat ${b.id}`;
    const cited = (b.claimIds || []).map((id) => byId[id]).filter(Boolean);
    if (!b.claimIds?.length) problems.push(`${where}: cites no claim`);
    for (const id of b.claimIds || []) {
      const c = byId[id];
      if (!c) problems.push(`${where}: cites unknown claim ${id}`);
      else if (c.status !== "verified") problems.push(`${where}: cites ${id}, which is ${c.status} — no claim ships on a single source`);
    }
    const hay = normForNumbers(cited.filter((c) => c.status === "verified").map((c) => [c.text, c.value, c.quote, c.date].filter(Boolean).join(" ")).join(" | "));
    const spokenAndShown = [b.narration, b.visual?.data?.primary, b.visual?.data?.secondary, b.visual?.data?.count].filter(Boolean).join(" ");
    for (const n of numberTokens(spokenAndShown)) {
      if (!hay.includes(n)) problems.push(`${where}: number "${n}" is not in a cited verified claim`);
    }
    const quoteHay = normWords(cited.map((c) => [c.quote, c.text, ...(c.support || []).map((s) => s.excerpt)].filter(Boolean).join(" ")).join(" ")).join(" ");
    for (const q of [...quotesIn(b.narration), ...(b.visual?.data?.quote ? [b.visual.data.quote] : [])]) {
      if (!quoteHay.includes(normWords(q).join(" "))) problems.push(`${where}: quote is not verbatim from a cited claim: "${q.slice(0, 60)}"`);
    }
    const low = String(b.narration).toLowerCase();
    for (const p of BANNED_PHRASES) if (low.includes(p)) problems.push(`${where}: banned phrase "${p}"`);
    problems.push(...visualProblems(b.visual, { config, entities, where }));
  }
  const hook = beats[0];
  if (hook && normWords(hook.narration).length > cfg.hookMaxWords) problems.push(`hook is ${normWords(hook.narration).length} words (max ${cfg.hookMaxWords})`);
  const words = wordCount(script);
  const estSeconds = Math.round((words / cfg.wordsPerSecond) * 10) / 10;
  if (estSeconds < cfg.minSeconds || estSeconds > cfg.maxSeconds) problems.push(`estimated ${estSeconds}s at ${cfg.wordsPerSecond} w/s is outside ${cfg.minSeconds}–${cfg.maxSeconds}s`);
  const grade = readingGrade(beats.map((b) => b.narration).join(" "));
  if (grade > cfg.maxReadingGrade) warnings.push(`reading grade ${grade} is above ${cfg.maxReadingGrade}`);
  if (!script.caption) problems.push("no IG caption");
  return { problems, warnings, words, estSeconds, readingGrade: grade };
}

export function rubricResult(critiques, cfg) {
  const means = {};
  for (const k of RUBRIC) {
    const vals = critiques.map((c) => Number(c.scores?.[k])).filter(Number.isFinite);
    means[k] = vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : 0;
  }
  const mean = Math.round((Object.values(means).reduce((a, b) => a + b, 0) / RUBRIC.length) * 100) / 100;
  const low = RUBRIC.filter((k) => means[k] < cfg.rubricMinEach);
  return { means, mean, low, pass: low.length === 0 && mean >= cfg.rubricMinMean };
}

const writeJson = (dir, name, doc) => fs.writeFileSync(path.join(dir, name), JSON.stringify(doc, null, 2));

export async function runScript({ jobDir, provider, config, entities = [] }) {
  const r1 = checkReview(jobDir, "R1");
  if (r1.status !== "approved") throw new Error(`script refused: R1 (backstory) is ${r1.status} — a human must approve it first`);
  const read = (n) => JSON.parse(fs.readFileSync(path.join(jobDir, n), "utf8"));
  const backstory = read("backstory.json");
  const facts = read("facts.json");
  const verified = facts.claims.filter((c) => c.status === "verified").map(({ independence: _i, ...c }) => c);
  const m = config.models, mt = config.maxTokens;

  let script = (await provider.complete({ stage: "script", model: m.script, system: SYSTEM_NEWS, prompt: scriptPrompt(backstory, verified, config), maxTokens: mt.script })).json;
  const rounds = [];
  let status = "script_quality_fail";
  for (let round = 0; round <= config.script.maxReviseRounds; round++) {
    const gates = scriptGates(script, facts, { config, entities });
    const critiques = [];
    for (const [stage, model] of [["critique", m.critique], ["critique2", m.critique2]]) {
      critiques.push((await provider.complete({ stage, priceStage: "critique", model, system: SYSTEM_NEWS, prompt: critiquePrompt(script, backstory, gates.problems), maxTokens: mt.critique })).json);
    }
    const rubric = rubricResult(critiques, config.script);
    rounds.push({ round, gateProblems: gates.problems, warnings: gates.warnings, words: gates.words, estSeconds: gates.estSeconds, readingGrade: gates.readingGrade, rubric, fixes: critiques.flatMap((c) => c.fixes || []) });
    if (gates.problems.length === 0 && rubric.pass) { status = "pass"; break; }
    if (round === config.script.maxReviseRounds) break;
    script = (await provider.complete({ stage: "revise", model: m.revise, system: SYSTEM_NEWS, prompt: revisePrompt(script, critiques, gates.problems, verified), maxTokens: mt.revise })).json;
  }
  script.storyId = backstory.storyId;
  writeJson(jobDir, "script.json", script);
  const last = rounds[rounds.length - 1];
  const report = { status, rounds, final: { problems: last.gateProblems, warnings: last.warnings, words: last.words, estSeconds: last.estSeconds, rubric: last.rubric } };
  writeJson(jobDir, "script_report.json", report);
  const r2 = writePacket(jobDir, "R2", { summary: { status, title: script.title, estSeconds: last.estSeconds, problems: last.gateProblems } });
  return { script, report, r2 };
}
