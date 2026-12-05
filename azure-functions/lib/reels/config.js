// Instagram Reels news-video pipeline — configuration (design v2,
// /workspace/quydly-analysis/premium-video-design-v2.md, IG Reels scope only).
//
// One place for every knob, env-overridable so an operator can tighten a cap or
// flip a kill switch from the Function App / render-host settings without a
// code change. SAFE DEFAULTS, on purpose:
//   - QUYDLY_REELS_LIVE        unset → no paid call (Anthropic, ElevenLabs) can run
//   - REELS_PUBLISH_ENABLED    unset → the publisher refuses to post anything
//   - REELS_PUBLISH_DRY_RUN    unset → even when enabled, publishing is a dry run
//   - REELS_GENERATIVE_VISUALS_ENABLED unset → no generative AI footage
//   - story gate               log_only → records its decision, blocks nothing
//
// Secrets are read from env only (never logged, never written to a manifest).

const num = (v, fallback) => {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const isTrue = (v) => /^(1|true|yes)$/i.test(String(v ?? "").trim());
const isExplicitFalse = (v) => /^(0|false|no)$/i.test(String(v ?? "").trim());

// Stage caps (USD) for one video — the worst case of every call is priced
// against these BEFORE the call (budget.js). Ported from Robotics 101's
// authoring/config.yaml stageCapsUsd and re-weighted for news: research and
// backstory get the most, because that is where the quality comes from.
export const DEFAULT_STAGE_CAPS_USD = Object.freeze({
  gate: 0.5,
  plan: 0.4,
  research: 2.5,
  extract: 0.75,
  backstory: 0.75,
  script: 1.0,
  critique: 1.5,
  revise: 1.5,
  narration: 0.75,
});

// Instagram Reels UI overlays (profile row, caption, action rail). Text must stay
// inside this box on a 1080×1920 frame. v1 design §5.2: keep text out of the
// bottom ~20 %, the right ~12 % and the top ~8 %.
export const IG_SAFE_AREA = Object.freeze({ width: 1080, height: 1920, top: 154, bottom: 384, left: 64, right: 130 });

export function reelsConfig(env = process.env) {
  return {
    live: env.QUYDLY_REELS_LIVE === "1",

    budget: {
      perVideoUsd: num(env.REELS_MAX_USD_PER_VIDEO, 8),
      monthUsd: num(env.REELS_MAX_USD_MONTH, 600),
      stageCapsUsd: { ...DEFAULT_STAGE_CAPS_USD },
      ledgerPath: env.REELS_LEDGER_PATH || ".reels/ledger.jsonl",
      maxRetriesPerStage: 2,
    },

    models: {
      gate: env.REELS_MODEL_GATE || "claude-sonnet-5-5",
      plan: env.REELS_MODEL_RESEARCH || "claude-sonnet-5-5",
      research: env.REELS_MODEL_RESEARCH || "claude-sonnet-5-5",
      extract: env.REELS_MODEL_EXTRACT || "claude-haiku-5-5",
      backstory: env.REELS_MODEL_WRITER || "claude-opus-5-5",
      script: env.REELS_MODEL_WRITER || "claude-opus-5-5",
      critique: env.REELS_MODEL_CRITIC || "claude-opus-5-5",
      critique2: env.REELS_MODEL_CRITIC2 || "claude-sonnet-5-5",
      revise: env.REELS_MODEL_WRITER || "claude-opus-5-5",
    },

    maxTokens: { gate: 800, plan: 2000, research: 6000, extract: 6000, backstory: 4000, script: 4000, critique: 2500, revise: 4000 },

    research: {
      maxSearches: num(env.REELS_RESEARCH_MAX_SEARCHES, 12),
      maxFetches: num(env.REELS_RESEARCH_MAX_FETCHES, 12),
      minVerifiedClaims: 4,
    },

    script: {
      targetSeconds: 75,
      minSeconds: 45,
      maxSeconds: 90,
      wordsPerSecond: 2.6,
      hookMaxWords: 12,
      maxReviseRounds: 2,
      rubricMinEach: 8,
      rubricMinMean: 8.5,
      maxReadingGrade: 9,
    },

    narration: {
      model: env.ELEVENLABS_MODEL || "eleven_v4",
      voiceId: env.ELEVENLABS_VOICE_ID || null,
      outputFormat: env.ELEVENLABS_OUTPUT_FORMAT || "mp3_44100_192",
      settings: { stability: 0.45, similarity_boost: 0.8 },
      settingsVersion: "news-v1",
      seed: 75,
      cacheDir: env.REELS_TTS_CACHE_DIR || ".reels/tts-cache",
      captionMaxWords: 3,
      captionMaxChars: 22,
    },

    visuals: {
      // Generative AI footage is OFF. There is no generator wired in at all;
      // turning this on only lets a labelled, non-photoreal shot pass the policy
      // check — something else still has to make it, under a new spend yes.
      generativeEnabled: isTrue(env.REELS_GENERATIVE_VISUALS_ENABLED),
      aiLabel: "AI illustration",
      illustrationLabel: "Illustration",
      aiDisclosureLine: "Contains AI-generated illustrations. No AI imagery depicts real people or events.",
      voiceDisclosureLine: "Narrated with an AI-generated voice.",
    },

    render: {
      remotionDir: env.REELS_REMOTION_DIR || "../video-pipeline-v2",
      composition: "NewsReel",
      entry: "src/render/Root.tsx",
      fps: 30,
      width: 1080,
      height: 1920,
      publicBaseUrl: env.REELS_PUBLIC_BASE_URL || null,
      workDir: env.REELS_WORK_DIR || ".reels/jobs",
    },

    qa: {
      minDurationSec: 45,
      maxDurationSec: 90,
      width: 1080,
      height: 1920,
      loudnessTargetLufs: -14,
      loudnessToleranceLu: 1,
      truePeakMaxDbtp: -1,
      safeArea: { ...IG_SAFE_AREA },
      minSources: 2,
    },

    approval: {
      expiryHours: num(env.REELS_APPROVAL_EXPIRY_HOURS, 6),
    },

    gate: {
      mode: "log_only", // the only mode built so far; the decision is recorded, nothing is blocked
      threshold: 75,
      weights: { newsworthiness: 0.3, narrative: 0.25, visual: 0.2, freshness: 0.1, sourceConfidence: 0.15 },
      floors: { newsworthiness: 6, narrative: 6, visual: 5, freshness: 4, sourceConfidence: 7 },
      anchorBlend: 0.4,
      maxAgeHours: 18,
      minConsistency: 0.3,
      minDomains: 2,
    },

    publish: {
      enabled: isTrue(env.REELS_PUBLISH_ENABLED),
      // Dry run unless explicitly turned off, so enabling publishing alone
      // still posts nothing until an operator also sets this to false.
      dryRun: !isExplicitFalse(env.REELS_PUBLISH_DRY_RUN),
      shareToFeed: !isExplicitFalse(env.REELS_SHARE_TO_FEED),
      maxPerDay: num(env.REELS_MAX_PER_DAY, 3),
      // Meta's `is_ai_generated` container flag ("AI info" label). On by default:
      // the narration is a synthetic voice, which Meta's Dec 2, 2026 rule plausibly
      // treats as "realistic-sounding audio" (design v2 §2.5).
      aiLabel: !isExplicitFalse(env.REELS_IG_AI_LABEL),
    },
  };
}

export default reelsConfig;
