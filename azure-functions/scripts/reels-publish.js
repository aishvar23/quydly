#!/usr/bin/env node
// Publish an approved reel to Instagram (or dry-run it).
//   REELS_PUBLISH_ENABLED=true node scripts/reels-publish.js --job <dir> --video-url https://cdn…/final.mp4 [--cover-url https://…jpg]
// Refuses unless publishing is enabled, QA passed, and a recorded human R3
// approval matches the exact MP4 + caption and has not expired. Dry run unless
// REELS_PUBLISH_DRY_RUN=false.

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { reelsConfig } from "../lib/reels/config.js";
import { publishReel } from "../lib/reels/publisher.js";

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const jobDir = opt("--job");
if (!jobDir) { console.error("usage: reels-publish.js --job <dir> --video-url <https url> [--cover-url <https url>]"); process.exit(2); }
const config = reelsConfig(process.env);
const videoUrl = opt("--video-url") || (config.render.publicBaseUrl ? `${config.render.publicBaseUrl.replace(/\/$/, "")}/${path.basename(jobDir)}/final.mp4` : null);
try {
  const r = await publishReel({
    jobDir, videoPath: path.join(jobDir, "render", "final.mp4"), caption: fs.readFileSync(path.join(jobDir, "ig_caption.txt"), "utf8"),
    videoUrl, coverUrl: opt("--cover-url"), config, logger: (l) => console.log(l),
  });
  console.log(JSON.stringify(r, null, 2));
} catch (e) {
  console.error(`${e.name}${e.code ? ` [${e.code}]` : ""}: ${e.message}`);
  process.exit(1);
}
