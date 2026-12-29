"use client";

import type { ConnectionAdvice } from "@/lib/stream/connection-state";
import { cn } from "@/utils/tailwind";

import { HEADLINE, roomButton, Spinner } from "./ui";

/**
 * Shown in place of the picture whenever the call is not connected, so the title
 * and time stay. `describeCallingState` owns the words and the action.
 */
export function ConnectionStateScreen({
  advice,
  isOffline,
  onRejoin,
  onLeave,
}: Readonly<{
  advice: ConnectionAdvice;
  isOffline: boolean;
  onRejoin: () => void;
  onLeave: () => void;
}>) {
  return (
    <div className="grid h-full min-h-0 place-items-center overflow-y-auto p-4">
      <div className="max-w-[32rem]" role="status" aria-live="polite">
        {/* Only the states the SDK is still working on get motion. */}
        {advice.tone !== "terminal" && !isOffline && (
          <Spinner className="mb-5 h-8 w-8" />
        )}
        <h2
          className={cn(
            HEADLINE,
            "text-[clamp(1.875rem,3.4vw,3rem)] leading-none",
          )}
        >
          {advice.title}
        </h2>
        <p className="mt-3 text-lg text-zinc-300">{advice.description}</p>
        {/* Leave is offered in every state: a screen over the whole call needs a way off. */}
        <div className="mt-6 flex flex-wrap gap-3">
          {advice.canRejoin && (
            <button
              type="button"
              onClick={onRejoin}
              className={roomButton("main")}
            >
              Join again
            </button>
          )}
          <button
            type="button"
            onClick={onLeave}
            className={roomButton("ghost")}
          >
            Leave
          </button>
        </div>
      </div>
    </div>
  );
}
