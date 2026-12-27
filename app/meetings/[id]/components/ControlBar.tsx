"use client";

import { OwnCapability, useCallStateHooks } from "@stream-io/video-react-sdk";
import {
  Hand,
  ListChecks,
  MessageCircle,
  MoreHorizontal,
  Users,
} from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";

import { CameraButton, MicButton, type OwnDevices } from "./DeviceButtons";
import { ReactionsControl } from "./ReactionsControl";
import { ScreenShareControl } from "./ScreenShareControl";
import { BarButton } from "./ui";
import { cn } from "@/utils/tailwind";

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

export interface RaisedHand {
  raised: boolean;
  onToggle: () => void;
}

/** In the bar, or in More on a phone once a microphone and a camera take its place. */
export function HandButton({
  hand,
  className,
}: Readonly<{ hand: RaisedHand; className?: string }>) {
  return (
    <BarButton
      data-testid="raise-hand-button"
      aria-pressed={hand.raised}
      label={hand.raised ? "Lower hand" : "Raise hand"}
      look={hand.raised ? "on" : "plain"}
      className={className}
      icon={<Hand className="h-6 w-6" />}
      onClick={hand.onToggle}
    />
  );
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
  hand?: RaisedHand;
  /** A class learner's own microphone and camera, before they have the right to use them. */
  ownDevices?: OwnDevices;
  /** A class host's lock control. */
  lock?: (className: string) => ReactNode;
  /** The host's Record button, where the session can be recorded. */
  record?: (className: string) => ReactNode;
  leave: ReactNode;
}

const WIDE_ONLY = "hidden lg:flex";

/** Keeps the keyboard's place when a lock swaps the microphone and camera for a raised hand, or back. */
function useKeepFocus(swap: string) {
  const group = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  useEffect(() => {
    if (hadFocus.current && document.activeElement === document.body) {
      group.current?.querySelector("button")?.focus();
    }
  }, [swap]);
  return {
    ref: group,
    onFocus: () => {
      hadFocus.current = true;
    },
    onBlur: (event: React.FocusEvent) => {
      // A button that leaves the page takes its focus nowhere.
      if (event.relatedTarget) hadFocus.current = false;
    },
  };
}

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
  ownDevices,
  lock,
  record,
  leave,
}: Readonly<ControlBarProps>) {
  const rights = useRoomRights();
  const speaks = rights.speak || ownDevices !== undefined;
  // While a press waits for its answer, a press on the other device joins it, also once the right has come.
  const isAsking = ownDevices !== undefined && ownDevices.asking.size > 0;
  const own = (hasRight: boolean) =>
    hasRight && !isAsking ? undefined : ownDevices;
  const voiceGroup = useKeepFocus(speaks ? "devices" : "hand");
  const look = (name: RoomPanel) => (panel === name ? "on" : "plain");

  return (
    <nav
      data-testid="control-bar"
      aria-label="Call controls"
      className={cn(
        "relative flex shrink-0 items-stretch gap-1 px-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 lg:px-4 lg:py-3 landscape-compact:py-1",
        // One control more than any other room, so each is a little narrower until there is space.
        lock && "lg:[&_button]:w-[4.9rem] xl:[&_button]:w-[5.5rem]",
      )}
    >
      <div {...voiceGroup} className="contents lg:flex lg:gap-1">
        {speaks && (
          <div className="flex min-w-0 flex-1 lg:flex-none [&>div]:w-full">
            <MicButton own={own(rights.speak)} />
          </div>
        )}
        {(rights.show || ownDevices) && <CameraButton own={own(rights.show)} />}
        {rights.speak && <ScreenShareControl className={WIDE_ONLY} />}
        {record?.(WIDE_ONLY)}
        {lock?.(WIDE_ONLY)}
        {hand && (
          <HandButton hand={hand} className={speaks ? WIDE_ONLY : undefined} />
        )}
        {rights.react && (
          <ReactionsControl
            className={speaks || hand ? WIDE_ONLY : undefined}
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
            className={speaks ? WIDE_ONLY : undefined}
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
