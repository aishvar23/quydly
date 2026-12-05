// Spending-cap guard + cost ledger for the Reels pipeline.
//
// Ported from Robotics 101 (`authoring/trace.py` Budget + `authoring/prices.yaml`):
//   1. BEFORE every paid call, price its WORST case (full max_tokens, every
//      allowed search, every narration character) and abort if it could break
//      the per-video cap, the stage cap, or the monthly cap.
//   2. AFTER the call, charge the real cost, append it to the ledger, and abort
//      if the ledger is now over any cap (a breach can't be "carried").
// Abort = throw BudgetExceeded. Callers never catch it to retry; the job stops.
//
// The ledger is JSONL (one line per call: ts, videoId, stage, provider, model,
// tokens/chars, usd). The month's spend is summed from it, so the monthly cap
// holds across processes that share the same ledger file.

import fs from "node:fs";
import path from "node:path";

const PRICES_URL = new URL("./prices.json", import.meta.url);
let _prices = null;
export function loadPrices() {
  if (!_prices) _prices = JSON.parse(fs.readFileSync(PRICES_URL, "utf8"));
  return _prices;
}

export class BudgetExceeded extends Error {
  constructor(message) {
    super(message);
    this.name = "BudgetExceeded";
  }
}

const EPS = 1e-9;
const round6 = (x) => Math.round(x * 1e6) / 1e6;

// Rough token estimate (chars / 4), used only for the worst-case pre-check.
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? "").length / 4));
}

export function priceLlm(model, { inputTokens = 0, outputTokens = 0, searches = 0, cacheHitTokens = 0 } = {}, prices = loadPrices()) {
  const m = prices.anthropic.models[model];
  if (!m) throw new Error(`no price for model ${JSON.stringify(model)} in lib/reels/prices.json`);
  const usd = ((inputTokens - cacheHitTokens) * m.input + cacheHitTokens * (m.cacheHit ?? m.input) + outputTokens * m.output) / 1e6
    + (searches * (prices.anthropic.searchPer1000 || 0)) / 1000;
  return round6(usd);
}

export function priceTts(model, characters, prices = loadPrices()) {
  const m = prices.elevenlabs.models[model];
  if (!m) throw new Error(`no price for voice model ${JSON.stringify(model)} in lib/reels/prices.json`);
  return round6((characters * m.per1kChars) / 1000);
}

// Append-only JSONL ledger. `path: null` keeps it in memory (tests).
export class Ledger {
  constructor({ path: file = null, now = () => new Date() } = {}) {
    this.path = file;
    this.now = now;
    this.memory = [];
  }

  records() {
    if (!this.path) return [...this.memory];
    if (!fs.existsSync(this.path)) return [];
    return fs.readFileSync(this.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  append(rec) {
    const row = { ts: this.now().toISOString(), ...rec };
    if (this.path) {
      fs.mkdirSync(path.dirname(this.path), { recursive: true });
      fs.appendFileSync(this.path, JSON.stringify(row) + "\n");
    } else {
      this.memory.push(row);
    }
    return row;
  }

  // Sum of usd for the calendar month (UTC) containing `at`.
  monthSpent(at = this.now()) {
    const ym = at.toISOString().slice(0, 7);
    return round6(this.records().filter((r) => String(r.ts).slice(0, 7) === ym).reduce((s, r) => s + (Number(r.usd) || 0), 0));
  }

  videoSpent(videoId) {
    return round6(this.records().filter((r) => r.videoId === videoId).reduce((s, r) => s + (Number(r.usd) || 0), 0));
  }
}

export class Budget {
  constructor({ perVideoUsd, monthUsd = null, stageCapsUsd = {}, monthSpent = 0, spent = 0 } = {}) {
    if (!(perVideoUsd > 0)) throw new Error("Budget: perVideoUsd must be > 0");
    this.perVideoUsd = perVideoUsd;
    this.monthUsd = monthUsd;
    this.stageCapsUsd = stageCapsUsd;
    this.monthSpent = monthSpent; // spent this month BEFORE this video started
    this.spent = spent;
    this.byStage = {};
  }

  check(stage, worstUsd) {
    if (!(worstUsd >= 0)) throw new BudgetExceeded(`${stage}: could not price the call — stopped before the call`);
    if (this.spent + worstUsd > this.perVideoUsd + EPS) {
      throw new BudgetExceeded(`${stage}: worst case $${worstUsd.toFixed(4)} would exceed the per-video cap ($${this.spent.toFixed(4)} of $${this.perVideoUsd.toFixed(2)} spent) — stopped before the call`);
    }
    const cap = this.stageCapsUsd[stage];
    if (cap != null && (this.byStage[stage] || 0) + worstUsd > cap + EPS) {
      throw new BudgetExceeded(`${stage}: worst case $${worstUsd.toFixed(4)} would exceed the stage cap $${cap.toFixed(2)} — stopped before the call`);
    }
    if (this.monthUsd != null && this.monthSpent + this.spent + worstUsd > this.monthUsd + EPS) {
      throw new BudgetExceeded(`${stage}: would exceed the monthly cap $${this.monthUsd.toFixed(2)} ($${(this.monthSpent + this.spent).toFixed(4)} spent this month) — stopped before the call`);
    }
  }

  charge(stage, usd) {
    this.spent = round6(this.spent + usd);
    this.byStage[stage] = round6((this.byStage[stage] || 0) + usd);
  }

  breach() {
    if (this.spent > this.perVideoUsd + EPS) return `spent $${this.spent.toFixed(4)} exceeds the per-video cap $${this.perVideoUsd.toFixed(2)}`;
    for (const [stage, usd] of Object.entries(this.byStage)) {
      const cap = this.stageCapsUsd[stage];
      if (cap != null && usd > cap + EPS) return `stage ${stage} spent $${usd.toFixed(4)} exceeds its cap $${cap.toFixed(2)}`;
    }
    if (this.monthUsd != null && this.monthSpent + this.spent > this.monthUsd + EPS) {
      return `month total $${(this.monthSpent + this.spent).toFixed(4)} exceeds the monthly cap $${this.monthUsd.toFixed(2)}`;
    }
    return null;
  }
}

// The guard every paid call goes through. One per video.
//   before(stage, worstUsd)  → throws BudgetExceeded, or returns
//   after(stage, record)     → charges record.usd, appends to the ledger, throws on breach
export function createSpendGuard({ config, ledger, videoId }) {
  const b = config.budget;
  const budget = new Budget({
    perVideoUsd: b.perVideoUsd,
    monthUsd: b.monthUsd,
    stageCapsUsd: b.stageCapsUsd,
    monthSpent: ledger.monthSpent(),
    spent: ledger.videoSpent(videoId),
  });
  let aborted = null;
  return {
    budget,
    ledger,
    videoId,
    before(stage, worstUsd) {
      if (aborted) throw new BudgetExceeded(`aborted earlier: ${aborted}`);
      try {
        budget.check(stage, worstUsd);
      } catch (e) {
        aborted = e.message;
        throw e;
      }
    },
    after(stage, record) {
      const usd = round6(Number(record.usd) || 0);
      budget.charge(stage, usd);
      ledger.append({ videoId, stage, ...record, usd });
      const why = budget.breach();
      if (why) {
        aborted = why;
        throw new BudgetExceeded(`${stage}: ${why} — aborting`);
      }
    },
    get spent() {
      return budget.spent;
    },
  };
}

// Paid calls need BOTH the live switch and the key. Never prints the key.
export function requireLive(config, env, keyVar) {
  if (!config.live) throw new Error(`paid call refused: QUYDLY_REELS_LIVE is not "1" (offline mode)`);
  if (!env[keyVar]) throw new Error(`paid call refused: ${keyVar} is not set`);
  return env[keyVar];
}
