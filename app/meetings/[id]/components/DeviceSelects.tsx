"use client";

import { useCallStateHooks } from "@stream-io/video-react-sdk";
import { useId } from "react";

import { cn } from "@/utils/tailwind";

import { FOCUS } from "./ui";

interface DeviceFieldProps {
  label: string;
  devices: MediaDeviceInfo[] | undefined;
  selected: string | undefined;
  onSelect: (deviceId: string) => Promise<unknown> | void;
}

function DeviceField({
  label,
  devices,
  selected,
  onSelect,
}: Readonly<DeviceFieldProps>) {
  const id = useId();
  return (
    <div className="grid min-w-0 gap-1">
      <label htmlFor={id} className="text-[0.9375rem] font-semibold">
        {label}
      </label>
      <select
        id={id}
        value={selected ?? ""}
        onChange={(event) => void onSelect(event.target.value)}
        className={cn(
          "h-12 w-full min-w-0 rounded-xl border-[1.5px] border-zinc-500 bg-black px-3 text-base text-white",
          FOCUS,
        )}
      >
        {!selected && <option value="">Default</option>}
        {devices?.map((device, index) => (
          <option key={device.deviceId} value={device.deviceId}>
            {device.label || `${label} ${index + 1}`}
          </option>
        ))}
      </select>
    </div>
  );
}

const useNoSpeaker = () => undefined;

/** Camera, microphone and speaker pickers; a listener is offered speakers only. */
export function DeviceSelects({
  listenOnly = false,
  className,
}: Readonly<{ listenOnly?: boolean; className?: string }>) {
  const hooks = useCallStateHooks();
  const { useCameraState, useMicrophoneState } = hooks;
  const useSpeakerState = hooks.useSpeakerState ?? useNoSpeaker;
  const camera = useCameraState();
  const microphone = useMicrophoneState();
  const speaker = useSpeakerState();

  return (
    <div className={cn("grid gap-3", className)}>
      {!listenOnly && (
        <>
          <DeviceField
            label="Camera"
            devices={camera.devices}
            selected={camera.selectedDevice}
            onSelect={(id) => camera.camera.select(id)}
          />
          <DeviceField
            label="Microphone"
            devices={microphone.devices}
            selected={microphone.selectedDevice}
            onSelect={(id) => microphone.microphone.select(id)}
          />
        </>
      )}
      {speaker?.devices && speaker.devices.length > 0 && (
        <DeviceField
          label="Speakers"
          devices={speaker.devices}
          selected={speaker.selectedDevice}
          onSelect={(id) => speaker.speaker.select(id)}
        />
      )}
    </div>
  );
}
