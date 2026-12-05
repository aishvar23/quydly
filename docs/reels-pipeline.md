# Instagram Reels news-video pipeline (design v2, IG Reels only)

Implements `premium-video-design-v2.md` for **Instagram Reels only** (YouTube Shorts and TikTok come later).
The quality budget goes into **backstory research, the script and narration**. There is **no generative AI footage**:
every picture is drawn in code by Quydly's existing Remotion modules.

Code: `azure-functions/lib/reels/`, CLIs in `azure-functions/scripts/reels-*.js`, composition
`video-pipeline-v2/src/render/compositions/NewsReel.tsx`, migration `backend/db/migration_reels_pipeline.sql`.
Ideas ported from Robotics 101 (`Alpha/robotics101-handoff`: authoring plan/research/extract/verify/script/critique,
the source allowlist, claim independence, the budget guard + `prices.yaml`, R1/R2/R3 review packets), adapted for news.

## Architecture

```
story (Supabase stories row)
  │
  ▼  story-gate.js ── LOG-ONLY: records wouldQualify/score/floors/pre-filters, proceed = true, blocks nothing
  ▼  research.js ──── plan → web research (allowlisted sources + the story's own source_documents)
  │                   → extract claims → independence.js (deterministic: 2 independent sources, tier A–C,
  │                   syndication/near-duplicate detection, excerpt must exist in the page, Wikipedia never counts)
  │                   → backstory.json (who · timeline · how we got here · what changed · contested · outline)
  ■  R1  human approves backstory + fact sheet + sources       (scripts/reels-approve.js --point R1)
  ▼  script.js ────── script → 2 critics → revise (≤ 2 rounds); deterministic gates: every claim verified,
  │                   every spoken number and quote traced to a cited claim, banned phrases, hook ≤ 12 words,
  │                   45–90 s at 2.6 w/s, visual policy (visual-policy.js)
  ■  R2  human approves script + gate report (R2 embeds the R1 hash: editing R1 voids R2)
  ▼  narration.js ─── ElevenLabs eleven_v4 /with-timestamps: audio + char alignment in one billed call;
  │                   cached by sha256(model+voice+settings+format+text); captions from the alignment (1–3 words)
  ▼  render.js ────── NewsReel props (modules timed to narration words) → `npx remotion render … NewsReel`
  │                   → ffmpeg 2-pass loudnorm −14 LUFS / −2 dBTP, H.264 CRF 18 yuv420p, AAC 48 kHz, +faststart
  ▼  qa.js ────────── duration 45–90 s · 1080×1920 (9:16) · h264/yuv420p/aac · loudness −14 ±1 LUFS, TP ≤ −1 ·
  │                   captions inside the IG safe area · ≥ 2 cited sources + Sources block (caption + on screen) ·
  │                   illustration/AI labels · provenance row per shot · real (non-offline) voice
  ■  R3  human approves the exact MP4 + caption (sha256-bound, expires after 6 h)
  ▼  publisher.js ─── REELS container → poll → media_publish via lib/social/instagram-graph.js
                      (OFF by default; dry run by default; is_ai_generated=true; daily cap 3)
```

Every paid call goes through `budget.js`: the worst case (full `max_tokens`, all searches, every narration
character) is priced from `prices.json` and checked **before** the call against the per-video cap, the stage cap
and the monthly cap (summed from the JSONL ledger); the real cost is ledgered after, and any breach aborts the job.

### AI visuals in news (enforced in `visual-policy.js`, `render.js`, `qa.js`)
- Generative AI footage is **off** (`REELS_GENERATIVE_VISUALS_ENABLED=false`), and the renderer refuses a
  generative beat even if the flag is on, because no generator is wired in.
- Even when allowed later, an AI shot may never depict a real/identifiable person, the actual event, real
  logos/documents/chyrons, violence, casualties or children, and must be stylised, non-photoreal and labelled
  "AI illustration". A label never fixes a forbidden depiction.
- Code-drawn explainer diagrams carry a persistent "Illustration" corner label; the caption adds
  "Diagrams are illustrations, not footage." and the synthetic-voice disclosure.
- Meta's `is_ai_generated` flag is set on every reel container (synthetic narration), `REELS_IG_AI_LABEL`.

### Story gate (log-only)
Deterministic pre-filters (video eligibility, consistency, ≥ 2 domains, ≤ 18 h, no-go topics) plus weighted
criteria (newsworthiness 30 %, narrative 25 %, visual 20 %, freshness 10 %, source confidence 15 %) with floors
and a 75 threshold, from v1 §1. In log-only mode the decision is written to `gate.json` (and can be stored in
`video_jobs.gate_decision`), and the job always continues. Blocking mode is not implemented yet.

## Run it in dry-run (no paid calls, nothing published)

```bash
cd azure-functions
npm ci
npm run test:reels                      # offline unit tests (fixtures, mocked fetch, no network)

# Offline job on the fictional fixture story: fixtures for every LLM stage, espeak-ng dry-run voice
J=.reels/jobs/lakeview
node scripts/reels-run.js --fixtures test/fixtures/reels/lakeview --job $J            # → awaiting_r1
node scripts/reels-approve.js --job $J --point R1 --approver "Your Name"              # human decision
node scripts/reels-run.js --fixtures test/fixtures/reels/lakeview --job $J            # → awaiting_r2
node scripts/reels-approve.js --job $J --point R2 --approver "Your Name"
node scripts/reels-run.js --fixtures test/fixtures/reels/lakeview --job $J            # renders $J/render/final.mp4 + QA
```
Rendering needs `video-pipeline-v2` installed (`cd video-pipeline-v2 && npm ci`); Remotion downloads its headless
Chrome on first render. The offline voice makes QA fail `narration.real_voice` on purpose, so a dry-run video can
never be approved for publishing. `--no-render` stops after building the props.

Publisher dry run (logs the exact REELS Graph request, calls nothing):
```bash
REELS_PUBLISH_ENABLED=true node scripts/reels-publish.js --job $J --video-url https://<public-host>/final.mp4
```
It still refuses unless QA passed and a valid R3 approval matches the MP4 + caption.

## Go live

1. Run `backend/db/migration_reels_pipeline.sql` in Supabase.
2. Set the keys and caps below in the render host's environment (never in the repo).
3. Paid authoring + narration: `QUYDLY_REELS_LIVE=1 node scripts/reels-run.js --story-id <id>`. It stops at R1 and R2.
4. Upload `render/final.mp4` to the public bucket (`REELS_PUBLIC_BASE_URL`), approve R3, then publish.
5. Turn on publishing only when you are ready: `REELS_PUBLISH_ENABLED=true` **and** `REELS_PUBLISH_DRY_RUN=false`.
   Every reel still needs its own recorded R3 approval; there is no auto-publish path.

| What | Env var | Notes |
|---|---|---|
| Live switch | `QUYDLY_REELS_LIVE=1` | Without it no Anthropic/ElevenLabs call can run |
| Anthropic key | `ANTHROPIC_API_KEY` | Separate key + cap from other projects; auto-reload off |
| ElevenLabs key | `ELEVENLABS_API_KEY` | Creator plan or higher (mp3_44100_192, library voices over API) |
| Narrator voice | `ELEVENLABS_VOICE_ID` | Library voice id or a consented PVC; model `ELEVENLABS_MODEL=eleven_v4` |
| Spend caps | `REELS_MAX_USD_PER_VIDEO` (default 8), `REELS_MAX_USD_MONTH` (default 600) | Checked before every paid call |
| Ledger | `REELS_LEDGER_PATH` | Shared JSONL so the monthly cap holds across runs |
| IG account | `INSTAGRAM_BUSINESS_ACCOUNT_ID` | IG professional (Business/Creator) account linked to a Facebook Page |
| IG token | `META_PAGE_ACCESS_TOKEN` | Long-lived Page token or (preferred) System User token |
| Graph version | `META_GRAPH_VERSION` | Pinned, e.g. `v21.0` |
| Meta app | `META_APP_ID`, `META_APP_SECRET` | Only for exchanging/refreshing tokens, not used at publish time |
| Render host | `REELS_REMOTION_DIR`, `REELS_WORK_DIR` | Where Remotion + ffmpeg run |
| Public video URL | `REELS_PUBLIC_BASE_URL` | Public HTTPS base the IG container fetches the MP4 from |
| Publishing | `REELS_PUBLISH_ENABLED`, `REELS_PUBLISH_DRY_RUN`, `REELS_MAX_PER_DAY`, `REELS_IG_AI_LABEL` | Off / dry-run / 3 / on by default |

Meta permissions for the Facebook-Login flow this code uses (graph.facebook.com + Page token), per Meta's
[Content Publishing guide](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/content-publishing)
and [Permissions reference](https://developers.facebook.com/docs/permissions): `instagram_basic`,
`instagram_content_publish`, `pages_read_engagement`, and `pages_show_list` (a listed dependency of
`instagram_content_publish`; also needed for `GET /me/accounts`). Add `ads_management` + `ads_read` only if the
Page role was granted through Business Manager. (The Instagram-Login flow on graph.instagram.com uses
`instagram_business_basic` + `instagram_business_content_publish` instead; this code does not use it.)
Accounts are limited to 100 API-published posts per 24 h (shared with the carousel publisher).
