"use client";

import {
  DefaultParticipantViewUI,
  hasAudio,
  hasScreenShare,
  hasVideo,
  MenuToggle,
  PaginatedGridLayout,
  ParticipantActionsContextMenu,
  SpeakerLayout,
  type StreamVideoParticipant,
  type ToggleMenuButtonProps,
  useCallStateHooks,
  useParticipantViewContext,
} from "@stream-io/video-react-sdk";
import { MoreHorizontal } from "lucide-react";
import { forwardRef } from "react";

import { useIsDesktop } from "@/hooks/use-media-query";
import { CO_PRESENTER_CALL_ROLE, HOST_CALL_ROLE } from "@/lib/stream/call-cid";
import { cn } from "@/utils/tailwind";

import { FOCUS } from "./ui";

export type CallLayoutType = "speaker" | "grid";

/** In a webinar or class only these get a tile: whoever can be seen or heard, and whoever runs the room. */
export function canBeSeenOrHeard(participant: StreamVideoParticipant): boolean {
  return (
    hasVideo(participant) ||
    hasAudio(participant) ||
    hasScreenShare(participant) ||
    Boolean(
      participant.roles?.some(
        (role) => role === HOST_CALL_ROLE || role === CO_PRESENTER_CALL_ROLE,
      ),
    )
  );
}

const TileMenuButton = forwardRef<HTMLButtonElement, ToggleMenuButtonProps>(
  function TileMenuButton({ menuShown }, ref) {
    const { participant } = useParticipantViewContext();
    return (
      <button
        ref={ref}
        type="button"
        aria-label={`More for ${participant.name || participant.userId}`}
        aria-expanded={menuShown}
        className={cn(
          "rm-tile-menu grid h-10 w-10 place-items-center rounded-lg bg-black/80 text-white",
          FOCUS,
        )}
      >
        <MoreHorizontal aria-hidden className="h-5 w-5" />
      </button>
    );
  },
);

/** Stream's own tile parts, with its menu behind a button that has a name. */
function TileUI() {
  return (
    <>
      <DefaultParticipantViewUI showMenuButton={false} />
      <MenuToggle
        strategy="fixed"
        placement="bottom-end"
        ToggleButton={TileMenuButton}
      >
        <ParticipantActionsContextMenu />
      </MenuToggle>
    </>
  );
}

const useNoScreenShare = () => false;

export function CallLayout({
  layout,
  isGroup,
}: Readonly<{ layout: CallLayoutType; isGroup: boolean }>) {
  const wide = useIsDesktop();
  const useScreenShare =
    useCallStateHooks().useHasOngoingScreenShare ?? useNoScreenShare;
  const sharing = useScreenShare();
  const filter = isGroup ? canBeSeenOrHeard : undefined;

  // A grid tile carries the camera only, so a shared screen always takes the speaker layout.
  if (layout === "grid" && !sharing) {
    return (
      <PaginatedGridLayout
        filterParticipants={filter}
        ParticipantViewUI={TileUI}
      />
    );
  }
  const pair = !isGroup && !sharing;
  return (
    <div className={cn("h-full w-full", pair && "rm-pair")}>
      <SpeakerLayout
        participantsBarPosition={!pair && wide ? "right" : "bottom"}
        filterParticipants={filter}
        ParticipantViewUIBar={TileUI}
        ParticipantViewUISpotlight={TileUI}
      />
    </div>
  );
}
