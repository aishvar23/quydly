// Backstory-first research → R1 (design v2 §2.2.2; Robotics 101 plan →
// research → extract → deterministic verify → outline).
//
// Output artifacts in jobDir (the R1 packet hashes the first three):
//   backstory.json   who / timeline / how we got here / what changed / contested / outline
//   facts.json       claims with status verified | single_source | unverified + independence evidence
//   sources.json     allowlisted sources with tier and publisher group (rejected ones listed too)
//   pages/<id>.txt   fetched page text (untrusted; kept for the excerpt check and the reviewer)
//   research_report.json  problems + counts
// The pipeline STOPS here until a human approves R1.

import fs from "node:fs";
import path from "node:path";
import { domainInfo, loadAllowlist, verifyClaims } from "./independence.js";
import { SYSTEM_NEWS, planPrompt, researchPrompt, extractPrompt, backstoryPrompt } from "./prompts.js";
import { writePacket } from "./review.js";

export class ResearchError extends Error {}

const writeJson = (dir, name, doc) => fs.writeFileSync(path.join(dir, name), JSON.stringify(doc, null, 2));

// Fixture fetcher: { [url]: { text, outboundLinks } }.
export function fixtureFetcher(pages) {
  return async (url) => {
    const p = pages[url];
    if (!p) throw new Error(`fixture fetcher: no page for ${url}`);
    return p;
  };
}

// Live fetcher (only used when QUYDLY_REELS_LIVE=1): plain HTTPS GET +
// Readability. No paid API. Page text is data, never executed.
export function httpFetcher({ fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  return async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "User-Agent": "QuydlyResearchBot/1.0" } });
    if (!res.ok) throw new Error(`fetch ${url}: HTTP ${res.status}`);
    const html = await res.text();
    const { JSDOM } = await import("jsdom");
    const { Readability } = await import("@mozilla/readability");
    const dom = new JSDOM(html, { url });
    const outboundLinks = [...dom.window.document.querySelectorAll("a[href]")].map((a) => a.href).filter((h) => /^https?:/.test(h)).slice(0, 300);
    const art = new Readability(dom.window.document).parse();
    return { text: (art?.textContent || "").replace(/\s+/g, " ").trim(), outboundLinks, title: art?.title || null };
  };
}

// Problems with the backstory: every cited claim must exist and be verified.
export function backstoryProblems(backstory, facts, cfg) {
  const byId = Object.fromEntries(facts.claims.map((c) => [c.claimId, c]));
  const probs = [];
  const cite = (where, ids) => {
    if (!Array.isArray(ids) || ids.length === 0) { probs.push(`${where}: cites no claim`); return; }
    for (const id of ids) {
      const c = byId[id];
      if (!c) probs.push(`${where}: cites unknown claim ${id}`);
      else if (c.status !== "verified") probs.push(`${where}: cites ${id}, which is ${c.status} (needs 2 independent sources)`);
    }
  };
  (backstory.who || []).forEach((w, i) => cite(`who[${i}]`, w.claimIds));
  (backstory.timeline || []).forEach((t, i) => cite(`timeline[${i}]`, t.claimIds));
  if (backstory.howWeGotHere) cite("howWeGotHere", backstory.howWeGotHere.claimIds);
  if (backstory.whatChanged) cite("whatChanged", backstory.whatChanged.claimIds);
  (backstory.contested || []).forEach((c, i) => cite(`contested[${i}]`, c.claimIds));
  (backstory.outline || []).forEach((o, i) => cite(`outline[${i}]`, o.claimIds));
  if ((backstory.timeline || []).length < 3) probs.push("timeline: fewer than 3 dated events — no real backstory");
  const verified = facts.claims.filter((c) => c.status === "verified").length;
  if (verified < cfg.research.minVerifiedClaims) probs.push(`only ${verified} verified claims (need ${cfg.research.minVerifiedClaims})`);
  return probs;
}

export async function runResearch({ story, provider, fetcher, config, jobDir, allow = loadAllowlist() }) {
  fs.mkdirSync(path.join(jobDir, "pages"), { recursive: true });
  const m = config.models, mt = config.maxTokens;

  // 1. plan
  const plan = (await provider.complete({ stage: "plan", model: m.plan, system: SYSTEM_NEWS, prompt: planPrompt(story, config), maxTokens: mt.plan })).json;

  // 2. research: web search proposes sources; the story's own scraped source
  //    documents are seeded first (already paid for by the ingestion pipeline).
  const allowedDomains = Object.keys(allow.domains).filter((d) => !allow.domains[d].neverCounts);
  const found = (await provider.complete({
    stage: "research", model: m.research, system: SYSTEM_NEWS, prompt: researchPrompt(story, plan, config, allowedDomains),
    maxTokens: mt.research, webSearch: config.research.maxSearches,
  })).json.sources || [];
  const seeds = (story.source_documents || []).filter((d) => d.url).map((d) => ({ url: d.url, title: d.title, publisher: d.issuer, publishedAt: d.date }));
  const seen = new Set();
  const accepted = [], rejected = [];
  for (const s of [...seeds, ...found]) {
    const key = String(s.url).replace(/[#?].*$/, "").replace(/\/$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    const info = domainInfo(s.url, allow);
    if (!info) { rejected.push({ url: s.url, reason: "not on the news allowlist (or blocked)" }); continue; }
    if (accepted.length >= config.research.maxFetches) { rejected.push({ url: s.url, reason: "fetch cap reached" }); continue; }
    accepted.push({ ...s, tier: info.tier, publisherGroup: info.group, domain: info.domain });
  }

  // fetch pages
  const texts = {};
  const sources = [];
  for (const s of accepted) {
    const sourceId = `s${sources.length + 1}`;
    try {
      const page = await fetcher(s.url);
      if (!page?.text || page.text.length < 200) { rejected.push({ url: s.url, reason: "page text too short" }); continue; }
      texts[sourceId] = page.text;
      fs.writeFileSync(path.join(jobDir, "pages", `${sourceId}.txt`), page.text);
      sources.push({ sourceId, url: s.url, title: s.title || page.title || null, publisher: s.publisher || null, publishedAt: s.publishedAt || null, tier: s.tier, publisherGroup: s.publisherGroup, outboundLinks: page.outboundLinks || [] });
    } catch (e) {
      rejected.push({ url: s.url, reason: `fetch failed: ${e.message}` });
    }
  }
  const sourcesDoc = { sources, rejected };
  if (sources.length < 2) throw new ResearchError(`only ${sources.length} usable allowlisted source(s); a reel needs at least 2`);

  // 3. extract claims, 4. verify deterministically
  const extracted = (await provider.complete({
    stage: "extract", model: m.extract, system: SYSTEM_NEWS,
    prompt: extractPrompt(story, sources.map((s) => ({ ...s, text: texts[s.sourceId] }))), maxTokens: mt.extract,
  })).json;
  const { facts, problems: verifyProblems } = verifyClaims({ claims: extracted.claims || [] }, sourcesDoc, texts, allow);

  // 5. backstory from VERIFIED claims only
  const verified = facts.claims.filter((c) => c.status === "verified").map(({ independence: _i, ...c }) => c);
  const backstory = (await provider.complete({ stage: "backstory", model: m.backstory, system: SYSTEM_NEWS, prompt: backstoryPrompt(story, verified), maxTokens: mt.backstory })).json;
  backstory.storyId = story.id;
  backstory.headline = story.headline;
  const problems = backstoryProblems(backstory, facts, config);

  writeJson(jobDir, "sources.json", sourcesDoc);
  writeJson(jobDir, "facts.json", facts);
  writeJson(jobDir, "backstory.json", backstory);
  const report = {
    storyId: story.id,
    plan,
    counts: { sources: sources.length, rejected: rejected.length, claims: facts.claims.length, verified: verified.length, singleSource: facts.claims.filter((c) => c.status === "single_source").length },
    verifyProblems,
    backstoryProblems: problems,
    ok: problems.length === 0,
  };
  writeJson(jobDir, "research_report.json", report);
  const r1 = writePacket(jobDir, "R1", { summary: { angle: backstory.angle, verifiedClaims: verified.length, problems } });
  return { plan, sources: sourcesDoc, facts, backstory, report, r1 };
}
