"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { format } from "date-fns";
import {
  Calendar,
  ChevronDown,
  ChevronUp,
  Clock,
  Cloud,
  ExternalLink,
  FileText,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { MediaPlayer, PlaybackRefusal } from "@/components/media/MediaPlayer";
import { cn } from "@/utils/tailwind";
import { z } from "zod";
import {
  friendlyFileError,
  resolveFileErrorCode,
} from "@/lib/documents/file-errors";
import { buildCaptionTrackDataUri } from "./caption-track";
import { planTypeLabel } from "@/lib/labels/plan-labels";

export type DateOrIsoString = string | Date | null;

export interface RecordingPlayerItem {
  id: string;
  title: string;
  playbackUrl?: string | null;
  durationMinutes?: number | null;
  durationInMinutes?: number | null;
  recordedAt?: DateOrIsoString;
  resolution?: string | null;
  storageType?: string | null;
  previewTranscript?: string | null;
  planType?: string | null;
  planTitle?: string | null;
  appointmentHref?: string | null;
}

export interface ResolvedPlaybackState {
  recordingId: string;
  url: string;
  previewTranscript?: string | null;
}

export interface RecordingPlayerModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly recording: RecordingPlayerItem | null;
  /** "Part 2 of 3" and similar, shown under the title. */
  readonly partLabel?: string | null;
  /** Plays the session's next part. */
  readonly onNextPart?: (() => void) | null;
}

const PlaybackPayloadSchema = z.object({
  code: z.string().optional(),
  removedAt: z.string().nullish(),
  removalReason: z.string().nullish(),
  recording: z
    .object({
      playbackUrl: z.string().nullish(),
      previewTranscript: z.string().nullish(),
    })
    .optional(),
  access: z
    .object({ level: z.string().optional(), reason: z.string().optional() })
    .optional(),
});

const removedDay = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

const REMOVED_BY_COPY: Partial<Record<string, string>> = {
  EXPERT_DELETED: "the expert",
  SUPPORT_ACTION: "Familiarise support",
};

const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  "SERVER_ERROR",
  "NETWORK",
  "STORAGE_UNAVAILABLE",
  "VENDOR_UNAVAILABLE",
  "RATE_LIMITED",
]);

/** Fixed copy for a playback refusal; server text is never shown. */
function playbackErrorCopy(
  status: number,
  payload: z.infer<typeof PlaybackPayloadSchema>,
): string {
  const code = resolveFileErrorCode(status, payload.code);
  if (code === "GONE") {
    const by = payload.removalReason
      ? REMOVED_BY_COPY[payload.removalReason]
      : undefined;
    if (by && payload.removedAt) {
      return `Removed by ${by} on ${removedDay.format(new Date(payload.removedAt))}.`;
    }
    return "This recording is no longer available.";
  }
  if (code === "NOT_FOUND") return "This recording is no longer available.";
  return friendlyFileError(code).description;
}

export function resolveActivePlaybackUrl(
  recording: Pick<RecordingPlayerItem, "id" | "playbackUrl"> | null,
  resolvedPlayback: ResolvedPlaybackState | null,
): string | null {
  if (!recording) return null;
  if (resolvedPlayback?.recordingId === recording.id) {
    return resolvedPlayback.url;
  }
  return recording.playbackUrl ?? null;
}

function formatDuration(minutes: number | null | undefined): string | null {
  if (typeof minutes !== "number" || minutes <= 0) return null;
  return `${minutes} min`;
}

function computeStorageBadge(
  storageType?: string | null,
): { label: string; permanent: boolean } | null {
  if (storageType === "PLATFORM") {
    return { label: "Saved to library", permanent: true };
  }
  if (storageType === "STREAM_S3") {
    return { label: "Saving to library", permanent: false };
  }
  return null;
}

/** Fetches the recording's playback URL, keeping its transcript; refusals carry fixed copy. */
async function fetchRecordingPlayback(
  id: string,
  signal: AbortSignal,
): Promise<ResolvedPlaybackState> {
  const response = await fetch(`/api/stream/recordings/${id}`, { signal });
  const parsed = PlaybackPayloadSchema.safeParse(
    await response.json().catch(() => ({})),
  );
  const payload = parsed.success ? parsed.data : {};
  if (!response.ok) {
    throw new PlaybackRefusal(
      playbackErrorCopy(response.status, payload),
      RETRYABLE_CODES.has(resolveFileErrorCode(response.status, payload.code)),
    );
  }
  const url = payload.recording?.playbackUrl ?? null;
  if (!url) {
    const metadataOnly = payload.access?.level === "METADATA_ONLY";
    throw new PlaybackRefusal(
      metadataOnly
        ? "Organisation and staff roles can see this recording's details but not play it."
        : "This recording is still processing. Try again in a few minutes.",
      !metadataOnly,
    );
  }
  return {
    recordingId: id,
    url,
    previewTranscript: payload.recording?.previewTranscript ?? null,
  };
}

/** A recording in a dialog: its details and transcript around the shared `MediaPlayer`. */
export function RecordingPlayerModal({
  open,
  onOpenChange,
  recording,
  partLabel = null,
  onNextPart = null,
}: Readonly<RecordingPlayerModalProps>) {
  const [resolvedPlayback, setResolvedPlayback] =
    useState<ResolvedPlaybackState | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const recordingId = recording?.id ?? null;

  const fetchPlaybackUrl = useCallback(
    async (signal: AbortSignal) => {
      if (!recordingId) {
        throw new PlaybackRefusal(
          "This recording is no longer available.",
          false,
        );
      }
      const resolved = await fetchRecordingPlayback(recordingId, signal);
      if (!signal.aborted) setResolvedPlayback(resolved);
      return resolved.url;
    },
    [recordingId],
  );

  // Each opening starts from the recording's own URL, as a fresh player does.
  useEffect(() => {
    setResolvedPlayback(null);
    setTranscriptOpen(false);
  }, [open, recordingId]);

  if (!recording) return null;

  const activePlaybackUrl = resolveActivePlaybackUrl(
    recording,
    resolvedPlayback,
  );
  const durationMins =
    recording.durationMinutes ?? recording.durationInMinutes ?? null;
  const formattedDuration = formatDuration(durationMins);
  const storageBadge = computeStorageBadge(recording.storageType);
  const fetchedTranscript =
    resolvedPlayback?.recordingId === recording.id
      ? (resolvedPlayback.previewTranscript ?? null)
      : null;
  const transcriptText =
    recording.previewTranscript?.trim() || fetchedTranscript?.trim() || null;
  const captionTrackSrc = buildCaptionTrackDataUri(transcriptText);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl p-5 sm:p-6">
        <DialogHeader className="space-y-1.5 pr-6 text-left">
          <div className="flex flex-wrap items-center gap-2">
            {recording.planType && (
              <span className="rounded bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                {planTypeLabel(recording.planType)}
              </span>
            )}
            {storageBadge && (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs font-medium",
                  storageBadge.permanent
                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                    : "bg-amber-500/10 text-amber-700 dark:text-amber-300",
                )}
              >
                <Cloud className="h-3 w-3" />
                {storageBadge.label}
              </span>
            )}
            {recording.resolution && (
              <span className="rounded bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                {recording.resolution}
              </span>
            )}
          </div>
          <DialogTitle className="text-lg font-semibold leading-snug">
            {recording.title}
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {recording.planTitle && <span>{recording.planTitle}</span>}
            {partLabel && <span>{partLabel}</span>}
            {recording.recordedAt && (
              <span className="inline-flex items-center gap-1">
                <Calendar className="h-3.5 w-3.5" />
                {format(new Date(recording.recordedAt), "d MMM yyyy")}
              </span>
            )}
            {formattedDuration && (
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3.5 w-3.5" />
                {formattedDuration}
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <MediaPlayer
            key={recording.id}
            title={recording.title}
            initialUrl={activePlaybackUrl}
            fetchPlaybackUrl={fetchPlaybackUrl}
            captionTracks={[
              { srcLang: "en", label: "Transcript", src: captionTrackSrc },
            ]}
            renderActions={({ url, failed }) => (
              <>
                {onNextPart && (
                  <Button
                    variant="secondary"
                    size="sm"
                    className="h-8 text-xs"
                    onClick={onNextPart}
                  >
                    Next part
                  </Button>
                )}
                {recording.appointmentHref && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs"
                    asChild
                  >
                    <Link href={recording.appointmentHref}>
                      Session details <span aria-hidden>&rarr;</span>
                    </Link>
                  </Button>
                )}
                {url && !failed && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 text-xs"
                    asChild
                  >
                    <a href={url} target="_blank" rel="noopener noreferrer">
                      Open in New Tab
                      <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
                    </a>
                  </Button>
                )}
              </>
            )}
          />

          {transcriptText && (
            <div className="rounded-lg border border-border bg-muted/40">
              <button
                type="button"
                onClick={() => setTranscriptOpen((prev) => !prev)}
                className="flex w-full items-center justify-between px-4 py-2.5 text-left text-xs font-medium text-foreground hover:bg-muted/60"
              >
                <span className="inline-flex items-center gap-1.5">
                  <FileText className="h-3.5 w-3.5 text-muted-foreground" />
                  Transcript / Notes
                </span>
                {transcriptOpen ? (
                  <ChevronUp className="h-4 w-4 text-muted-foreground" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-muted-foreground" />
                )}
              </button>
              {transcriptOpen && (
                <div className="border-t border-border px-4 py-3 text-xs leading-relaxed text-muted-foreground whitespace-pre-line max-h-48 overflow-y-auto">
                  {transcriptText}
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
