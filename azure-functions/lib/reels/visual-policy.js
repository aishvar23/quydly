// Rules for visuals in news reels (design v2 §2.3–2.4), enforced in code.
//
// Picture hierarchy: licensed real footage/photos (with provenance) → data
// graphics, maps, timelines and quote cards drawn in code from verified claims
// → illustrative explainers drawn in code, labelled "Illustration" →
// generative AI imagery, OFF by default.
//
// Generative AI, even when switched on, may NEVER: depict a real or
// identifiable person; depict the actual event as if it were footage; use real
// logos/documents/chyrons; show violence, casualties or children; or fill a gap
// where the claim depends on visual evidence. Allowed only if stylised,
// non-photoreal, and labelled "AI illustration". A label never fixes a
// forbidden depiction.

// Code-drawn visual types → the existing Remotion module that draws them
// (video-pipeline-v2/src/render/modules).
export const CODE_DRAWN = Object.freeze({
  hook_strap: "HookStrap",
  number_card: "NumberCard",
  quote_card: "QuoteCard",
  timeline: "TimelineCard",
  map: "MapCallout",
  dossier: "DossierCard",
  impact: "ImpactCard",
  evidence_shelf: "EvidenceShelf",
  outro: "OutroLockup",
  illustration: "HookStrap", // code-drawn explainer, always labelled "Illustration"
});
export const LICENSED = new Set(["photo", "footage"]);
export const GENERATIVE = new Set(["ai_image", "ai_video"]);

const EVENT_TERMS = /\b(protest|riot|crash|fire|explosion|battle|war|bomb|shooting|courtroom|trial|press conference|disaster|flood|earthquake|damage|aftermath|arrest|funeral|rally|wreck)\b/i;
const HARM_TERMS = /\b(blood|corpse|dead|body|bodies|casualt|wounded|weapon|gun|child|children|kid|minor|baby)\b/i;
const SOURCE_TERMS = /\b(logo|uniform|insignia|document|screenshot|chyron|newspaper|letterhead|badge|flag of)\b/i;
const PHOTOREAL = /\b(photo ?real|realistic|photograph|cinematic|35mm|dslr|hyper.?real|documentary still)\b/i;

export function isGenerative(visual) {
  return GENERATIVE.has(visual?.type) || visual?.aiGenerated === true;
}

// Problems (blocking) for one beat's visual. `entities` are names of real
// people/orgs in the story — an AI prompt may not mention any of them.
export function visualProblems(visual, { config, entities = [], where = "visual" } = {}) {
  const probs = [];
  if (!visual || !visual.type) return [`${where}: no visual — a beat needs an honest visual or the script changes`];
  const t = visual.type;
  if (isGenerative(visual)) {
    if (!config.visuals.generativeEnabled) return [`${where}: generative AI visuals are off (REELS_GENERATIVE_VISUALS_ENABLED) — use a code-drawn graphic`];
    const desc = [visual.prompt, visual.description, JSON.stringify(visual.data || {})].filter(Boolean).join(" ");
    if (visual.depictsRealPerson !== false) probs.push(`${where}: AI visual must declare depictsRealPerson=false`);
    if (visual.depictsActualEvent !== false) probs.push(`${where}: AI visual must declare depictsActualEvent=false`);
    if (visual.nonPhotoreal !== true || PHOTOREAL.test(desc)) probs.push(`${where}: AI visual must be stylised and non-photoreal`);
    if (EVENT_TERMS.test(desc)) probs.push(`${where}: AI visual may not depict the actual event`);
    if (HARM_TERMS.test(desc)) probs.push(`${where}: AI visual may not show violence, casualties or children`);
    if (SOURCE_TERMS.test(desc)) probs.push(`${where}: AI visual may not use logos, documents, uniforms or chyrons`);
    for (const e of entities) if (e && desc.toLowerCase().includes(String(e).toLowerCase())) probs.push(`${where}: AI visual mentions a real person/organisation (${e})`);
    if (visual.evidential === true) probs.push(`${where}: AI visual cannot fill a beat whose claim depends on visual evidence`);
    return probs;
  }
  if (LICENSED.has(t)) {
    const a = visual.asset || {};
    if (!a.sourceUrl || !a.license || !a.credit) probs.push(`${where}: licensed ${t} needs sourceUrl, license and credit (provenance row)`);
    return probs;
  }
  if (!CODE_DRAWN[t]) probs.push(`${where}: unknown visual type ${t}`);
  return probs;
}

// Label the shot needs on screen (null = none).
export function requiredLabel(visual, config) {
  if (isGenerative(visual)) return config.visuals.aiLabel;
  if (visual?.type === "illustration" || visual?.illustrative === true) return config.visuals.illustrationLabel;
  return null;
}
