"use client";

import { CallStats } from "@stream-io/video-react-sdk";
import { type ReactNode, useState } from "react";

import { ReportConcernButton } from "@/components/events/ReportConcernButton";

import type { CallLayoutType } from "./CallLayout";
import { DeviceSelects } from "./DeviceSelects";
import { IncomingVideoOptions } from "./IncomingVideoOptions";
import { OptionRow } from "./OptionRow";
import { FOCUS } from "./ui";

function Heading({ children }: Readonly<{ children: ReactNode }>) {
  return <h3 className="mb-1 mt-5 font-bold first:mt-0">{children}</h3>;
}

/** Everything that is not on the bar; on a phone, the rest of the bar too. */
export function MorePanel({
  extraControls,
  layout,
  onLayoutChange,
  listenOnly,
  onWriteQuestion,
  callId,
}: Readonly<{
  /** The bar's controls a phone has no room for. */
  extraControls: ReactNode;
  layout: CallLayoutType;
  onLayoutChange: (layout: CallLayoutType) => void;
  listenOnly: boolean;
  /** Offered in a one-to-one call, where Questions is not on the bar. */
  onWriteQuestion?: () => void;
  callId: string | null;
}>) {
  const [showStats, setShowStats] = useState(false);
  return (
    <section
      className="min-h-0 flex-1 overflow-y-auto p-4"
      // Scrolls, so the keyboard must be able to reach it.
      tabIndex={0}
      aria-label="More options"
    >
      <div className="mb-5 grid grid-cols-3 gap-2 empty:hidden lg:hidden">
        {extraControls}
      </div>

      <Heading>How people are shown</Heading>
      <OptionRow
        label="The speaker large"
        chosen={layout === "speaker"}
        onClick={() => onLayoutChange("speaker")}
      />
      <OptionRow
        label="Everyone the same size"
        chosen={layout === "grid"}
        onClick={() => onLayoutChange("grid")}
      />

      <Heading>Video you receive</Heading>
      <IncomingVideoOptions />

      <Heading>Your devices</Heading>
      <DeviceSelects listenOnly={listenOnly} className="mt-2" />

      {onWriteQuestion && (
        <>
          <Heading>Questions list</Heading>
          <OptionRow
            label="Write down a question"
            hint="So it isn’t forgotten before the call ends."
            onClick={onWriteQuestion}
          />
        </>
      )}

      <Heading>If something is wrong</Heading>
      <OptionRow
        label="Connection details"
        hint="Numbers our team may ask you for."
        expanded={showStats}
        onClick={() => setShowStats((shown) => !shown)}
      />
      {showStats && (
        <div className="rm-stats str-video mt-2">
          <CallStats />
        </div>
      )}
      {callId && (
        <div className="py-2">
          <ReportConcernButton
            endpoint={`/api/meetings/${encodeURIComponent(callId)}/support`}
            className={`min-h-11 px-0 text-base font-semibold ${FOCUS}`}
          />
          <p className="text-sm text-zinc-300">
            Opens in a new tab, so you don’t leave the call.
          </p>
        </div>
      )}
    </section>
  );
}
