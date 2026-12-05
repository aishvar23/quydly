// LLM providers for the Reels pipeline (ported from Robotics 101
// `authoring/llm.py`: FixtureProvider / AnthropicProvider).
//
// Every provider exposes one method:
//   complete({ stage, model, system, prompt, maxTokens, webSearch? })
//     → { json, text, model, usage: { input_tokens, output_tokens, searches }, usd }
//
// Every call goes through the spend guard: worst case priced and checked
// BEFORE the call, real cost charged and ledgered AFTER. The fixture provider
// goes through the same guard at $0, so tests exercise the real code path.
//
// AnthropicProvider refuses unless QUYDLY_REELS_LIVE=1 AND ANTHROPIC_API_KEY is
// set. The SDK client is injectable; tests pass a fake and never open a socket.

import fs from "node:fs";
import path from "node:path";
import { estimateTokens, priceLlm, requireLive } from "./budget.js";

// Pull the first JSON object out of a model reply (it may wrap it in prose or
// a ```json fence). Throws if there is none — callers treat that as a failed stage.
export function parseJsonReply(text) {
  const s = String(text ?? "");
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : s;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model reply contained no JSON object");
  return JSON.parse(body.slice(start, end + 1));
}

// Canned replies keyed by stage. A stage called more than once (critique,
// revise) reads `<stage>.<n>.json` first (n = 1, 2, …), then `<stage>.json`.
export class FixtureProvider {
  constructor({ dir = null, responses = null, guard }) {
    if (!guard) throw new Error("FixtureProvider: a spend guard is required");
    this.dir = dir;
    this.responses = responses;
    this.guard = guard;
    this.calls = [];
    this.counts = {};
  }

  _load(stage, n) {
    if (this.responses) {
      const r = this.responses[`${stage}.${n}`] ?? this.responses[stage];
      if (r === undefined) throw new Error(`FixtureProvider: no fixture for stage ${stage}`);
      return typeof r === "function" ? r(n) : r;
    }
    for (const name of [`${stage}.${n}.json`, `${stage}.json`]) {
      const p = path.join(this.dir, name);
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, "utf8"));
    }
    throw new Error(`FixtureProvider: no fixture for stage ${stage} in ${this.dir}`);
  }

  async complete({ stage, prompt = "", maxTokens = 1000, priceStage = null }) {
    const ledgerStage = priceStage || stage;
    this.guard.before(ledgerStage, 0);
    const n = (this.counts[stage] = (this.counts[stage] || 0) + 1);
    const json = JSON.parse(JSON.stringify(this._load(stage, n)));
    const usage = { input_tokens: estimateTokens(prompt), output_tokens: Math.min(maxTokens, estimateTokens(JSON.stringify(json))), searches: 0 };
    this.guard.after(ledgerStage, { provider: "fixture", model: "fixture-model", input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, usd: 0 });
    this.calls.push({ stage, n });
    return { json, text: JSON.stringify(json), model: "fixture-model", usage, usd: 0 };
  }
}

export class AnthropicProvider {
  constructor({ config, guard, env = process.env, client = null, logger = null }) {
    if (!guard) throw new Error("AnthropicProvider: a spend guard is required");
    this.config = config;
    this.guard = guard;
    this.env = env;
    this.client = client;
    this.logger = logger;
  }

  async _client() {
    if (this.client) return this.client;
    const apiKey = requireLive(this.config, this.env, "ANTHROPIC_API_KEY");
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    this.client = new Anthropic({ apiKey });
    return this.client;
  }

  async complete({ stage, model, system = "", prompt, maxTokens, webSearch = 0, priceStage = null }) {
    // The live switch is checked even when a client was injected.
    requireLive(this.config, this.env, "ANTHROPIC_API_KEY");
    const ledgerStage = priceStage || stage;
    const worst = priceLlm(model, { inputTokens: estimateTokens(system) + estimateTokens(prompt), outputTokens: maxTokens, searches: webSearch });
    // Research pages come back as tool results and add input tokens we can't
    // see in advance: reserve 20k input tokens per allowed search.
    const reserve = webSearch ? priceLlm(model, { inputTokens: 20000 * webSearch }) : 0;
    this.guard.before(ledgerStage, worst + reserve);

    const client = await this._client();
    const req = { model, max_tokens: maxTokens, system, messages: [{ role: "user", content: prompt }] };
    if (webSearch) req.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: webSearch }];
    let msg;
    try {
      msg = await client.messages.create(req);
    } catch (e) {
      // A failed call may still bill input tokens; ledger the worst-case input so caps stay honest.
      this.guard.after(ledgerStage, { provider: "anthropic", model, failed: true, usd: priceLlm(model, { inputTokens: estimateTokens(system) + estimateTokens(prompt) }) });
      throw e;
    }
    const u = msg.usage || {};
    const searches = u.server_tool_use?.web_search_requests || 0;
    const usd = priceLlm(model, {
      inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0),
      cacheHitTokens: u.cache_read_input_tokens || 0,
      outputTokens: u.output_tokens || 0,
      searches,
    });
    this.guard.after(ledgerStage, { provider: "anthropic", model: msg.model || model, input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0, searches, usd });
    const text = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
    return { json: parseJsonReply(text), text, model: msg.model || model, usage: { ...u, searches }, usd, raw: msg };
  }
}

// Pick the provider: fixtures unless live is explicitly on.
export function makeProvider({ config, guard, fixtureDir = null, env = process.env, client = null }) {
  if (!config.live) {
    if (!fixtureDir) throw new Error("offline mode needs a fixture dir (set QUYDLY_REELS_LIVE=1 for paid calls)");
    return new FixtureProvider({ dir: fixtureDir, guard });
  }
  return new AnthropicProvider({ config, guard, env, client });
}
