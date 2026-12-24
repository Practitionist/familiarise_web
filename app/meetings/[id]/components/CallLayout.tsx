"use client";

import { PaginatedGridLayout, SpeakerLayout } from "@stream-io/video-react-sdk";

import { useIsDesktop } from "@/hooks/use-media-query";

export type CallLayoutType = "grid" | "speaker-left" | "speaker-right";

export function CallLayout({ layout }: Readonly<{ layout: CallLayoutType }>) {
  const wide = useIsDesktop();
  if (layout === "grid") return <PaginatedGridLayout />;
  // A side bar's 280px tiles leave a phone no room for the speaker, so there the bar goes below.
  const side = layout === "speaker-right" ? "left" : "right";
  return <SpeakerLayout participantsBarPosition={wide ? side : "bottom"} />;
}
