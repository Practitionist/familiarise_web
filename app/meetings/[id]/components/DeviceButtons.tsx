"use client";

import {
  SpeakingWhileMutedNotification,
  useCallStateHooks,
} from "@stream-io/video-react-sdk";
import { Camera, CameraOff, Mic, MicOff } from "lucide-react";

import { useToast } from "@/hooks/use-toast";

import type { VoiceDevice } from "./class-room-copy";
import { BarButton, Spinner } from "./ui";

const useNoDevice = () => undefined;

const BLOCKED =
  "Tap the lock beside the address, allow it, and come back here.";

/** How a class learner turns on a device they have no right to use yet: our server is asked first. */
export interface OwnDevices {
  /** The devices they pressed and wait for. */
  asking: ReadonlySet<VoiceDevice>;
  onPress: (device: VoiceDevice) => Promise<void>;
}

/** The look of a button while its press is answered; it stays focusable, and a second press does nothing. */
const waitingLook = (isWaiting: boolean) =>
  isWaiting
    ? { "aria-busy": true, "aria-disabled": true, look: "plain" as const }
    : {};

/** Microphone on and off, with Stream's own "you are muted" hint. */
export function MicButton({ own }: Readonly<{ own?: OwnDevices }>) {
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useMicrophoneState = hooks.useMicrophoneState ?? useNoDevice;
  const state = useMicrophoneState();
  if (!state) return null;
  const isWaiting = own?.asking.has("mic") === true;
  const on = !own && !(state.optimisticIsMute ?? !state.isEnabled);

  const press = () => {
    if (state.hasBrowserPermission === false) {
      toast({
        title: "Your browser is blocking the microphone",
        description: BLOCKED,
      });
      return;
    }
    if (own) return void own.onPress("mic");
    void state.microphone
      .toggle()
      .catch((error) => console.error("Error toggling microphone:", error));
  };

  return (
    <SpeakingWhileMutedNotification>
      <BarButton
        data-testid="mic-button"
        label={isWaiting ? "Turning on…" : on ? "Mute" : "Unmute"}
        look={on ? "plain" : "off"}
        {...waitingLook(isWaiting)}
        className="w-full"
        icon={
          isWaiting ? (
            <Spinner className="h-6 w-6" />
          ) : on ? (
            <Mic className="h-6 w-6" />
          ) : (
            <MicOff className="h-6 w-6" />
          )
        }
        onClick={press}
      />
    </SpeakingWhileMutedNotification>
  );
}

export function CameraButton({ own }: Readonly<{ own?: OwnDevices }>) {
  const { toast } = useToast();
  const hooks = useCallStateHooks();
  const useCameraState = hooks.useCameraState ?? useNoDevice;
  const state = useCameraState();
  if (!state) return null;
  const isWaiting = own?.asking.has("camera") === true;
  const on = !own && !(state.optimisticIsMute ?? !state.isEnabled);

  const press = () => {
    if (state.hasBrowserPermission === false) {
      toast({
        title: "Your browser is blocking the camera",
        description: BLOCKED,
      });
      return;
    }
    if (own) return void own.onPress("camera");
    void state.camera
      .toggle()
      .catch((error) => console.error("Error toggling camera:", error));
  };

  return (
    <BarButton
      data-testid="camera-button"
      aria-pressed={on}
      label={isWaiting ? "Turning on…" : "Camera"}
      look={on ? "plain" : "off"}
      {...waitingLook(isWaiting)}
      icon={
        isWaiting ? (
          <Spinner className="h-6 w-6" />
        ) : on ? (
          <Camera className="h-6 w-6" />
        ) : (
          <CameraOff className="h-6 w-6" />
        )
      }
      onClick={press}
    />
  );
}
