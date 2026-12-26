"use client";

import { useCall, useCallStateHooks } from "@stream-io/video-react-sdk";

import {
  applyIncomingVideoSetting,
  incomingVideoLabels,
  incomingVideoSettings,
  resolveIncomingVideoSetting,
} from "@/lib/stream/incoming-video";

import { OptionRow } from "./OptionRow";

const useNoIncoming = () => ({ enabled: true, preferredResolution: undefined });

/**
 * Receive-side video quality: the one lever a participant has over their own
 * downlink, and the largest cost control in the video subsystem, because Stream
 * bills the resolution each participant receives (see lib/stream/incoming-video).
 * The current value is read from the call, so it stays honest if anything else changes it.
 */
export function IncomingVideoOptions() {
  const call = useCall();
  const hooks = useCallStateHooks();
  const useIncomingVideoSettings =
    hooks.useIncomingVideoSettings ?? useNoIncoming;
  const current = resolveIncomingVideoSetting(useIncomingVideoSettings());

  return (
    <div role="group" aria-label="Video you receive">
      {incomingVideoSettings.map((setting) => {
        const { label, hint } = incomingVideoLabels[setting];
        return (
          <OptionRow
            key={setting}
            label={label}
            hint={hint.replace(" — ", ", ")}
            chosen={current === setting}
            onClick={() => {
              if (call) applyIncomingVideoSetting(call, setting);
            }}
          />
        );
      })}
    </div>
  );
}
