"use client";

import {
  OwnCapability,
  useCall,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { MonitorUp } from "lucide-react";

import { useToast } from "@/hooks/use-toast";

import { BarButton } from "./ui";

/** Feature-detected, never user-agent sniffed: iOS Safari has no `getDisplayMedia`. */
export function canShareScreen(): boolean {
  return (
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getDisplayMedia)
  );
}

const useNoScreenShareState = () => undefined;
const useNoCapabilities = () => undefined;
const useNoSettings = () => undefined;

/** The screen-share toggle, rendered only where the browser can capture a screen and the call allows it; whoever is already sharing can always stop. */
export function ScreenShareControl({
  className,
}: Readonly<{ className?: string }>) {
  const call = useCall();
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useScreenShareState =
    hooks.useScreenShareState ?? useNoScreenShareState;
  const useOwnCapabilities = hooks.useOwnCapabilities ?? useNoCapabilities;
  const share = useScreenShareState();
  const capabilities = useOwnCapabilities() ?? [];
  const useCallSettings = hooks.useCallSettings ?? useNoSettings;
  const allowed = useCallSettings()?.screensharing?.enabled !== false;
  const sharing = share ? !share.optimisticIsMute : false;
  if (!canShareScreen() || (!allowed && !sharing)) return null;

  const toggle = async () => {
    if (!call || !share) return;
    try {
      // Someone on stage holds no screen-share right yet, so pressing it asks the host.
      if (
        !sharing &&
        capabilities.length > 0 &&
        !capabilities.includes(OwnCapability.SCREENSHARE)
      ) {
        await call.requestPermissions({
          permissions: [OwnCapability.SCREENSHARE],
        });
        toast({ title: "You've asked the host if you can share your screen." });
        return;
      }
      await share.screenShare.toggle();
    } catch (error) {
      console.error("Error toggling screen share:", error);
    }
  };

  return (
    <BarButton
      data-testid="screen-share"
      aria-pressed={sharing}
      label={sharing ? "Stop sharing" : "Share"}
      look={sharing ? "on" : "plain"}
      className={className}
      icon={<MonitorUp className="h-6 w-6" />}
      onClick={() => void toggle()}
    />
  );
}
