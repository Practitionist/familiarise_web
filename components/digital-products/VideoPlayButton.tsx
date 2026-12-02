"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { Play } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MediaPlayer, PlaybackRefusal } from "@/components/media/MediaPlayer";
import { formatRunningTime } from "@/lib/digital-products/constants";
import { assetPlaybackSchema } from "@/schemas/digital-products";

const assetPlayPath = (productId: string, assetId: string) =>
  `/api/digital-products/${encodeURIComponent(productId)}/assets/${encodeURIComponent(assetId)}/play`;

/** Fixed copy per refusal code; a retry is offered only where it could help. */
const REFUSALS: Record<string, { message: string; retryable: boolean }> = {
  NOT_ENTITLED: { message: "You don't own this product.", retryable: false },
  FILE_REMOVED: {
    message: "The expert removed this video.",
    retryable: false,
  },
  NOT_FOUND: {
    message: "This video is no longer available.",
    retryable: false,
  },
  TAKEN_DOWN: { message: "This product was taken down.", retryable: false },
  NOT_PLAYABLE: {
    message: "Only videos can be played here.",
    retryable: false,
  },
};

/** A paid video the player gives up on stays refundable through support. */
const UNPLAYABLE_REFUND_NOTE = (
  <>
    If it still won&apos;t play,{" "}
    <Link
      href="/support"
      className="font-medium text-foreground underline-offset-4 hover:underline"
    >
      contact support
    </Link>
    : a video you bought and can&apos;t play can be refunded.
  </>
);

/** A fresh inline playback URL for one product video from the play route. */
async function fetchAssetPlaybackUrl(
  productId: string,
  assetId: string,
  signal: AbortSignal,
): Promise<string> {
  const res = await fetch(assetPlayPath(productId, assetId), {
    signal,
    cache: "no-store",
  });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const code =
      typeof body === "object" && body !== null && "code" in body
        ? String(body.code)
        : "";
    const refusal = REFUSALS[code];
    if (refusal) throw new PlaybackRefusal(refusal.message, refusal.retryable);
    throw new PlaybackRefusal(
      res.status === 429
        ? "Too many requests. Try again in a few minutes."
        : "Something went wrong. Try again.",
      true,
    );
  }
  const parsed = assetPlaybackSchema.safeParse(body);
  if (!parsed.success) {
    throw new PlaybackRefusal("Something went wrong. Try again.", true);
  }
  return parsed.data.url;
}

/** Play opens the video in a dialog; the link is fetched only when it opens. */
export function VideoPlayButton({
  productId,
  assetId,
  name,
  durationSeconds,
  confirmFirst,
  onPlayResult,
  paid = false,
}: Readonly<{
  productId: string;
  assetId: string;
  name: string;
  durationSeconds: number | null;
  /** Set while the first play needs the buyer's confirmation; it calls `play` once they agree. */
  confirmFirst?: (play: () => void) => void;
  /** Told whether each play request succeeded; only a success means the server recorded the play. */
  onPlayResult?: (ok: boolean) => void;
  /** The viewer bought this video; a seller's preview and a free claim leave it unset. */
  paid?: boolean;
}>) {
  const [open, setOpen] = useState(false);
  const fetchPlaybackUrl = useCallback(
    async (signal: AbortSignal) => {
      try {
        const url = await fetchAssetPlaybackUrl(productId, assetId, signal);
        onPlayResult?.(true);
        return url;
      } catch (error) {
        onPlayResult?.(false);
        throw error;
      }
    },
    [productId, assetId, onPlayResult],
  );
  const length = formatRunningTime(durationSeconds);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0 px-2.5 sm:px-3"
        aria-label={`Play ${name}`}
        onClick={() =>
          confirmFirst ? confirmFirst(() => setOpen(true)) : setOpen(true)
        }
      >
        <Play className="h-3.5 w-3.5 sm:mr-1.5" aria-hidden />
        <span className="hidden sm:inline">Play</span>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-4xl p-5 sm:p-6">
          <DialogHeader className="space-y-1.5 pr-6 text-left">
            <DialogTitle className="break-words text-lg font-semibold leading-snug">
              {name}
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {length ?? "Video"}
            </DialogDescription>
          </DialogHeader>
          <MediaPlayer
            key={assetId}
            title={name}
            fetchPlaybackUrl={fetchPlaybackUrl}
            unplayableNote={paid ? UNPLAYABLE_REFUND_NOTE : null}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
