// Source independence + claim verification, deterministic (no LLM).
// Ported from Robotics 101 `authoring/independence.py` (PLAN-authoring §3.2–3.4)
// with a news allowlist (sources.json).
//
// Two sources supporting a claim are independent only if (1) different
// publisher groups, (2) not near-duplicates (word 5-gram shingle Jaccard < 0.5
// and no shared run of ≥ 25 words — catches syndicated wire copy), (3) neither
// links to / cites the other, (4) they don't cite the same upstream, (5) neither
// is Wikipedia. Every excerpt must be present in its stored page text (no
// fabricated citations). A claim is `verified` with ≥ 2 independent sources,
// at least one in tier A–C; `single_source` when supported once; otherwise
// `unverified`. Fetched page text is untrusted data and is never executed.

import fs from "node:fs";

export const SHINGLE_N = 5;
export const JACCARD_MAX = 0.5;
export const SHARED_RUN_MAX = 25;

let _allow = null;
export function loadAllowlist() {
  if (!_allow) _allow = JSON.parse(fs.readFileSync(new URL("./sources.json", import.meta.url), "utf8"));
  return _allow;
}

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
}

// Allowlist entry for a URL, or null (not allowlisted, or blocked).
export function domainInfo(url, allow = loadAllowlist()) {
  const host = hostOf(url);
  if (!host) return null;
  if ((allow.blocked || []).some((b) => host === b || host.endsWith("." + b))) return null;
  const parts = host.split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    const cand = parts.slice(i).join(".");
    if (allow.domains[cand]) return { domain: cand, ...allow.domains[cand] };
  }
  for (const rule of allow.suffixRules || []) {
    if (host === rule.suffix || host.endsWith("." + rule.suffix)) {
      const n = rule.suffix.split(".").length + 1;
      const reg = parts.slice(-n).join(".");
      return { domain: reg, group: reg, tier: rule.tier };
    }
  }
  return null;
}

export const normWords = (text) => String(text ?? "").toLowerCase().match(/[a-z0-9]+/g) || [];

export function shingles(text, n = SHINGLE_N) {
  const w = normWords(text);
  const out = new Set();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(" "));
  return out;
}

export function jaccard(a, b) {
  const sa = shingles(a), sb = shingles(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const s of sa) if (sb.has(s)) inter++;
  return inter / (sa.size + sb.size - inter);
}

export function longestSharedRun(a, b) {
  const wa = normWords(a), wb = normWords(b);
  if (!wa.length || !wb.length) return 0;
  const idx = new Map();
  wb.forEach((w, j) => { if (!idx.has(w)) idx.set(w, []); idx.get(w).push(j); });
  let best = 0, prev = new Map();
  for (const w of wa) {
    const cur = new Map();
    for (const j of idx.get(w) || []) {
      const v = (prev.get(j - 1) || 0) + 1;
      cur.set(j, v);
      if (v > best) best = v;
    }
    prev = cur;
  }
  return best;
}

export function excerptPresent(excerpt, text) {
  const e = normWords(excerpt).join(" ");
  return e.length > 0 && normWords(text).join(" ").includes(e);
}

const refsOf = (s) => new Set([...(s.outboundLinks || []), ...(s.references || [])].map((r) => String(r).toLowerCase().replace(/\/$/, "")));

export function pairIndependence(a, b, textA, textB, allow = loadAllowlist()) {
  const ia = domainInfo(a.url, allow), ib = domainInfo(b.url, allow);
  const ev = {
    publisherGroups: [ia?.group ?? a.publisherGroup ?? null, ib?.group ?? b.publisherGroup ?? null],
    jaccard: Math.round(jaccard(textA, textB) * 1000) / 1000,
    longestSharedRun: longestSharedRun(textA, textB),
  };
  const reasons = [];
  if (!ia || !ib) reasons.push("not allowlisted");
  if (ia?.neverCounts || ib?.neverCounts) reasons.push("wikipedia never counts");
  if (ev.publisherGroups[0] && ev.publisherGroups[0] === ev.publisherGroups[1]) reasons.push("same publisher group");
  if (ev.jaccard >= JACCARD_MAX || ev.longestSharedRun >= SHARED_RUN_MAX) reasons.push("near-duplicate / syndicated");
  const ra = refsOf(a), rb = refsOf(b);
  const ua = String(a.url).toLowerCase().replace(/\/$/, ""), ub = String(b.url).toLowerCase().replace(/\/$/, "");
  if (ra.has(ub) || rb.has(ua)) reasons.push("cite each other");
  const shared = [...ra].filter((r) => rb.has(r));
  if (shared.length) reasons.push("same upstream");
  ev.citeHits = shared.sort();
  ev.independent = reasons.length === 0;
  ev.reasons = reasons;
  return ev;
}

// facts = { claims: [{ claimId, text, kind, support: [{ sourceId, excerpt }], status? }] }
// sources = { sources: [{ sourceId, url, title, tier, publisherGroup, outboundLinks }] }
// texts = { [sourceId]: pageText }
export function verifyClaims(facts, sources, texts, allow = loadAllowlist()) {
  const byId = Object.fromEntries(sources.sources.map((s) => [s.sourceId, s]));
  const problems = [];
  const claims = facts.claims.map((c0) => {
    const c = { ...c0 };
    const good = [];
    for (const sup of c.support || []) {
      const src = byId[sup.sourceId];
      if (!src) { problems.push(`${c.claimId}: cites unknown source ${sup.sourceId}`); continue; }
      if (!excerptPresent(sup.excerpt, texts[src.sourceId] || "")) {
        problems.push(`${c.claimId}: excerpt not found in ${src.sourceId} (fabricated citation?)`);
        continue;
      }
      if (!good.includes(src)) good.push(src);
    }
    const pairs = [];
    for (let i = 0; i < good.length; i++) {
      for (let j = i + 1; j < good.length; j++) {
        pairs.push({ sources: [good[i].sourceId, good[j].sourceId], ...pairIndependence(good[i], good[j], texts[good[i].sourceId], texts[good[j].sourceId], allow) });
      }
    }
    const okPair = pairs.some((p) => p.independent && p.sources.some((s) => "ABC".includes(byId[s].tier)));
    if (c.status === "contradicted") { /* stays contradicted */ }
    else if (okPair) c.status = "verified";
    else if (good.length) c.status = "single_source";
    else c.status = "unverified";
    c.independence = { pairs };
    return c;
  });
  return { facts: { ...facts, claims }, problems };
}
