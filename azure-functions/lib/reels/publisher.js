// Instagram Reels publisher for news reels — built on the existing REELS
// container flow in lib/social/instagram-graph.js (create REELS container →
// poll status_code → media_publish).
//
// Refuses unless ALL of these hold, checked in this order:
//   1. REELS_PUBLISH_ENABLED=true            (OFF by default)
//   2. QA passed (qa_report.json, re-run checks are the pipeline's job)
//   3. a RECORDED HUMAN APPROVAL (R3) bound to the exact MP4 sha256 + caption
//      sha256, not expired — re-hashed right now
//   4. the per-day reel cap is not reached
//   5. the MP4 is at a public HTTPS URL (the IG container fetches it)
// Then: dry run (default; logs the exact Graph request, calls nothing) unless
// REELS_PUBLISH_DRY_RUN=false.

import fs from "node:fs";
import path from "node:path";
import * as ig from "../social/instagram-graph.js";
import { checkPublishApproval } from "./review.js";

export class PublishRefused extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PublishRefused";
    this.code = code;
  }
}

export async function publishReel({
  jobDir, videoPath, caption, videoUrl, coverUrl = null, config, env = process.env,
  postedToday = 0, now = new Date(), fetchImpl = fetch, sleepImpl, logger = () => {}, creds = null,
}) {
  const pub = config.publish;
  if (!pub.enabled) throw new PublishRefused("disabled", "publishing is OFF (set REELS_PUBLISH_ENABLED=true to enable)");

  const qaPath = path.join(jobDir, "qa_report.json");
  const qa = fs.existsSync(qaPath) ? JSON.parse(fs.readFileSync(qaPath, "utf8")) : null;
  if (!qa?.pass) throw new PublishRefused("qa_failed", "QA has not passed for this reel");

  const appr = checkPublishApproval({ jobDir, videoPath, caption, now });
  if (appr.status !== "approved") throw new PublishRefused(`approval_${appr.status}`, `no valid human approval: ${appr.status}${appr.message ? ` — ${appr.message}` : ""}`);

  if (postedToday >= pub.maxPerDay) throw new PublishRefused("daily_cap", `daily reel cap reached (${postedToday}/${pub.maxPerDay})`);
  if (!/^https:\/\//i.test(String(videoUrl || ""))) throw new PublishRefused("no_public_url", "the MP4 needs a public HTTPS URL (REELS_PUBLIC_BASE_URL) for the IG container");

  const dryRun = pub.dryRun;
  // Creds are only required for a real post; a dry run works without them.
  const c = creds || (dryRun ? { igUserId: env.INSTAGRAM_BUSINESS_ACCOUNT_ID || "DRYRUN-IG-USER", accessToken: "DRYRUN", graphVersion: env.META_GRAPH_VERSION || "v21.0" } : ig.credsFromEnv(env));
  const result = await ig.publish({ post_text: caption }, {
    creds: c, reelUrl: videoUrl, reelOptions: { shareToFeed: pub.shareToFeed, isAiGenerated: pub.aiLabel, coverUrl },
    fetchImpl, sleepImpl, logger, dryRun,
  });
  const record = { dryRun, platformPostId: result.platformPostId, approvedBy: appr.approver, approvedAt: appr.approvedAt, publishedAt: dryRun ? null : now.toISOString(), rawResponse: result.rawResponse };
  fs.writeFileSync(path.join(jobDir, dryRun ? "publish.dry-run.json" : "publish.json"), JSON.stringify(record, null, 2));
  return record;
}
