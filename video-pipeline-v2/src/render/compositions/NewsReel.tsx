// NewsReel — 9:16 Instagram Reels composition for the azure-functions/lib/reels
// pipeline (design v2, IG Reels only). It REUSES the existing EvidenceVideo
// module router (HookStrap, NumberCard, QuoteCard, TimelineCard, MapCallout,
// DossierCard, ImpactCard, EvidenceShelf, OutroLockup) and adds three
// reel-specific layers on top:
//   1. ReelCaptionLayer — burned-in captions inside the Instagram Reels safe
//      area. Geometry comes from props.captionBox, computed by the pipeline so
//      the QA check and the render read the same numbers.
//   2. ShotLabels — the persistent corner label ("Illustration" /
//      "AI illustration") on every illustrative shot, per the news AI rules.
//   3. SourcesLine — on-screen source credit during the close.
// No generative footage is rendered here: every module is drawn in code.

import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { EvidenceVideo } from "./EvidenceVideo";
import { BRAND } from "../shared/brand";
import type { SubtitleCue, VideoProps } from "../shared/types";

export type CaptionBox = { top: number; left: number; right: number; height: number; fontSize: number; maxLines: number };
export type ShotLabel = { startSec: number; endSec: number; text: string };

export type NewsReelProps = VideoProps & {
  captions: SubtitleCue[];
  captionBox: CaptionBox;
  labels: ShotLabel[];
  sourcesLine: string;
  sourcesLineFromSec: number;
  labelBox: { top: number; left: number };
};

const useTime = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  return frame / fps;
};

const ReelCaptionLayer: React.FC<{ captions: SubtitleCue[]; box: CaptionBox; accentColor: string }> = ({ captions, box, accentColor }) => {
  const t = useTime();
  const cue = captions.find((c) => t >= c.start && t < c.end);
  if (!cue) return null;
  return (
    <div style={{ position: "absolute", top: box.top, left: box.left, right: box.right, height: box.height, display: "flex", alignItems: "center", justifyContent: "center" }}>
      <div style={{
        background: "rgba(0,0,0,0.80)", borderRadius: 10, padding: "10px 22px", borderBottom: `4px solid ${accentColor}`,
        color: BRAND.text, fontFamily: BRAND.fontFamily, fontSize: box.fontSize, fontWeight: 800, lineHeight: 1.18,
        textAlign: "center", maxWidth: "100%", overflow: "hidden",
        display: "-webkit-box", WebkitLineClamp: box.maxLines, WebkitBoxOrient: "vertical",
      }}>
        {cue.text}
      </div>
    </div>
  );
};

const ShotLabels: React.FC<{ labels: ShotLabel[]; box: { top: number; left: number } }> = ({ labels, box }) => {
  const t = useTime();
  const label = labels.find((l) => t >= l.startSec && t < l.endSec);
  if (!label) return null;
  return (
    <div style={{
      position: "absolute", top: box.top, left: box.left, padding: "6px 12px", borderRadius: 6,
      background: "rgba(0,0,0,0.72)", border: "1px solid rgba(255,255,255,0.35)",
      color: BRAND.text, fontFamily: BRAND.fontFamily, fontSize: 24, fontWeight: 800, letterSpacing: 1.2, textTransform: "uppercase",
    }}>
      {label.text}
    </div>
  );
};

const SourcesLine: React.FC<{ text: string; fromSec: number; box: CaptionBox }> = ({ text, fromSec, box }) => {
  const t = useTime();
  if (!text || t < fromSec) return null;
  return (
    <div style={{
      position: "absolute", top: box.top - 64, left: box.left, right: box.right, textAlign: "center",
      color: BRAND.muted, fontFamily: BRAND.fontFamily, fontSize: 24, fontWeight: 700,
    }}>
      {text}
    </div>
  );
};

export const NewsReel: React.FC<NewsReelProps> = (props) => (
  <AbsoluteFill style={{ background: BRAND.bg }}>
    <EvidenceVideo {...props} subtitles={[]} primaryCountry={null} publishedDate={null} />
    <ShotLabels labels={props.labels} box={props.labelBox} />
    <SourcesLine text={props.sourcesLine} fromSec={props.sourcesLineFromSec} box={props.captionBox} />
    <ReelCaptionLayer captions={props.captions} box={props.captionBox} accentColor={props.accentColor} />
  </AbsoluteFill>
);
