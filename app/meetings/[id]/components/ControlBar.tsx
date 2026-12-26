"use client";

import { OwnCapability, useCallStateHooks } from "@stream-io/video-react-sdk";
import {
  Hand,
  ListChecks,
  MessageCircle,
  MoreHorizontal,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";

import { CameraButton, MicButton } from "./DeviceButtons";
import { ReactionsControl } from "./ReactionsControl";
import { ScreenShareControl } from "./ScreenShareControl";
import { BarButton } from "./ui";

export type RoomPanel = "chat" | "qa" | "participants" | "more" | null;

const useNoCapabilities = () => undefined;

/** What this person may publish and react with; unknown reads as allowed, and Stream enforces it. */
export function useRoomRights() {
  const useOwnCapabilities =
    useCallStateHooks().useOwnCapabilities ?? useNoCapabilities;
  const capabilities: string[] = useOwnCapabilities() ?? [];
  const may = (capability: string) =>
    capabilities.length === 0 || capabilities.includes(capability);
  return {
    speak: may(OwnCapability.SEND_AUDIO),
    show: may(OwnCapability.SEND_VIDEO),
    react: may(OwnCapability.CREATE_REACTION),
  };
}

export interface ControlBarProps {
  panel: RoomPanel;
  onToggle: (panel: Exclude<RoomPanel, null>) => void;
  chatAllowed: boolean;
  isGroup: boolean;
  unreadChat: number;
  openQuestions: number;
  handsWaiting: number;
  /** An attendee's hand, where they may ask to speak. */
  hand?: { raised: boolean; onToggle: () => void };
  /** The host's Record button, where the session can be recorded. */
  record?: (className: string) => ReactNode;
  leave: ReactNode;
}

const WIDE_ONLY = "hidden lg:flex";

/** One bar with words, the same places in every kind of session. A phone keeps five. */
export function ControlBar({
  panel,
  onToggle,
  chatAllowed,
  isGroup,
  unreadChat,
  openQuestions,
  handsWaiting,
  hand,
  record,
  leave,
}: Readonly<ControlBarProps>) {
  const rights = useRoomRights();
  const look = (name: RoomPanel) => (panel === name ? "on" : "plain");

  return (
    <nav
      data-testid="control-bar"
      aria-label="Call controls"
      className="relative flex shrink-0 items-stretch gap-1 px-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 lg:px-4 lg:py-3 landscape-compact:py-1"
    >
      <div className="contents lg:flex lg:gap-1">
        {rights.speak && (
          <div className="flex min-w-0 flex-1 lg:flex-none [&>div]:w-full">
            <MicButton />
          </div>
        )}
        {rights.show && <CameraButton />}
        {rights.speak && <ScreenShareControl className={WIDE_ONLY} />}
        {record?.(WIDE_ONLY)}
        {hand && (
          <BarButton
            data-testid="raise-hand-button"
            aria-pressed={hand.raised}
            label={hand.raised ? "Lower hand" : "Raise hand"}
            look={hand.raised ? "on" : "plain"}
            icon={<Hand className="h-6 w-6" />}
            onClick={hand.onToggle}
          />
        )}
        {rights.react && (
          <ReactionsControl
            className={rights.speak || hand ? WIDE_ONLY : undefined}
          />
        )}
      </div>
      <div className="contents lg:ml-auto lg:flex lg:gap-1">
        {chatAllowed && (
          <BarButton
            data-testid="toggle-chat-drawer"
            aria-pressed={panel === "chat"}
            label="Chat"
            look={look("chat")}
            badge={panel === "chat" ? 0 : unreadChat}
            badgeLabel="unread"
            icon={<MessageCircle className="h-6 w-6" />}
            onClick={() => onToggle("chat")}
          />
        )}
        {chatAllowed && isGroup && (
          <BarButton
            data-testid="toggle-qa-drawer"
            aria-pressed={panel === "qa"}
            label="Questions"
            look={look("qa")}
            badge={panel === "qa" ? 0 : openQuestions}
            badgeLabel="open"
            className={rights.speak ? WIDE_ONLY : undefined}
            icon={<ListChecks className="h-6 w-6" />}
            onClick={() => onToggle("qa")}
          />
        )}
        <BarButton
          data-testid="toggle-people-panel"
          aria-pressed={panel === "participants"}
          label="People"
          look={look("participants")}
          badge={panel === "participants" ? 0 : handsWaiting}
          badgeLabel="would like to speak"
          className={WIDE_ONLY}
          icon={<Users className="h-6 w-6" />}
          onClick={() => onToggle("participants")}
        />
        <BarButton
          data-testid="toggle-more-panel"
          aria-pressed={panel === "more"}
          label="More"
          look={look("more")}
          icon={<MoreHorizontal className="h-6 w-6" />}
          onClick={() => onToggle("more")}
        />
        {leave}
      </div>
    </nav>
  );
}
