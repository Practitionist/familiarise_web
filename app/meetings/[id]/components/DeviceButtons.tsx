"use client";

import {
  SpeakingWhileMutedNotification,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { Camera, CameraOff, Mic, MicOff } from "lucide-react";

import { useToast } from "@/hooks/use-toast";

import { BarButton } from "./ui";

const useNoDevice = () => undefined;

const BLOCKED =
  "Tap the lock beside the address, allow it, and come back here.";

/** Microphone on and off, with Stream's own "you are muted" hint. */
export function MicButton() {
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useMicrophoneState = hooks.useMicrophoneState ?? useNoDevice;
  const state = useMicrophoneState();
  if (!state) return null;
  const on = !(state.optimisticIsMute ?? !state.isEnabled);

  const press = () => {
    if (state.hasBrowserPermission === false) {
      toast({
        title: "Your browser is blocking the microphone",
        description: BLOCKED,
      });
      return;
    }
    void state.microphone
      .toggle()
      .catch((error) => console.error("Error toggling microphone:", error));
  };

  return (
    <SpeakingWhileMutedNotification>
      <BarButton
        data-testid="mic-button"
        label={on ? "Mute" : "Unmute"}
        look={on ? "plain" : "off"}
        className="w-full"
        icon={on ? <Mic className="h-6 w-6" /> : <MicOff className="h-6 w-6" />}
        onClick={press}
      />
    </SpeakingWhileMutedNotification>
  );
}

export function CameraButton() {
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useCameraState = hooks.useCameraState ?? useNoDevice;
  const state = useCameraState();
  if (!state) return null;
  const on = !(state.optimisticIsMute ?? !state.isEnabled);

  const press = () => {
    if (state.hasBrowserPermission === false) {
      toast({
        title: "Your browser is blocking the camera",
        description: BLOCKED,
      });
      return;
    }
    void state.camera
      .toggle()
      .catch((error) => console.error("Error toggling camera:", error));
  };

  return (
    <BarButton
      data-testid="camera-button"
      aria-pressed={on}
      label="Camera"
      look={on ? "plain" : "off"}
      icon={
        on ? <Camera className="h-6 w-6" /> : <CameraOff className="h-6 w-6" />
      }
      onClick={press}
    />
  );
}
