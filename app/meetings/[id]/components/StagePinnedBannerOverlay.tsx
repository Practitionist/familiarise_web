"use client";

import { X } from "lucide-react";

import type { StagePinnedBanner } from "@/lib/meetings/stage-qa";
import { cn } from "@/utils/tailwind";

import { FOCUS } from "./ui";

interface StagePinnedBannerOverlayProps {
  banner: StagePinnedBanner | null;
  isHost: boolean;
  onUnpin: () => void;
  isUpdating?: boolean;
  error?: string | null;
}

/** The question a host has put on the screen, over the bottom of the picture. */
export function StagePinnedBannerOverlay({
  banner,
  isHost,
  onUnpin,
  isUpdating = false,
  error = null,
}: Readonly<StagePinnedBannerOverlayProps>) {
  if (!banner) return null;

  return (
    <div
      data-testid="stage-on-screen-banner"
      role="status"
      aria-live="polite"
      className="absolute inset-x-3 bottom-3 z-10 flex items-start gap-3 rounded-2xl bg-white p-4 text-black shadow-xl sm:right-auto sm:max-w-[34rem]"
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm">{banner.authorName} asks</p>
        <p className="mt-0.5 break-words text-lg font-bold leading-snug">
          {banner.text}
        </p>
        {isHost && error && (
          <p className="mt-1.5 text-sm text-red-700">{error}</p>
        )}
      </div>
      {isHost && (
        <button
          type="button"
          disabled={isUpdating}
          onClick={onUnpin}
          aria-label="Take off the screen"
          className={cn(
            "grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-zinc-100 disabled:opacity-60",
            FOCUS,
          )}
        >
          <X aria-hidden className="h-5 w-5" />
        </button>
      )}
    </div>
  );
}
