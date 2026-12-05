"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  ExternalLink,
  Gauge,
  Loader2,
  RefreshCw,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { friendlyFileError } from "@/lib/documents/file-errors";

const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;
type PlaybackSpeed = (typeof PLAYBACK_SPEEDS)[number];

interface CaptionTrack {
  src: string;
  label: string;
  srcLang: string;
}

/** A refusal with fixed copy; a retry is offered only when it could succeed. */
export class PlaybackRefusal extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "PlaybackRefusal";
  }
}

const PLAYBACK_STALL_MS = 20_000;

interface PlayerViewportProps {
  readonly title: string;
  readonly url: string | null;
  readonly isLoadingUrl: boolean;
  readonly fetchError: string | null;
  /** Shown under the error only when the source failed twice in a row. */
  readonly unplayableNote: ReactNode;
  /** False for refusals a retry cannot change (access, removal). */
  readonly canRetry: boolean;
  readonly captionTracks: readonly CaptionTrack[];
  readonly videoRef: React.RefObject<HTMLVideoElement>;
  readonly savedTimeRef: React.MutableRefObject<number>;
  readonly playbackSpeed: PlaybackSpeed;
  readonly onRetry: () => void;
  readonly onVideoError: () => void;
  readonly onVideoCanPlay: () => void;
  readonly onVideoLoaded: () => void;
}

function PlayerViewport({
  title,
  url,
  isLoadingUrl,
  fetchError,
  unplayableNote,
  canRetry,
  captionTracks,
  videoRef,
  savedTimeRef,
  playbackSpeed,
  onRetry,
  onVideoError,
  onVideoCanPlay,
  onVideoLoaded,
}: Readonly<PlayerViewportProps>) {
  if (fetchError) {
    return (
      <div className="flex aspect-video w-full flex-col items-center justify-center gap-2.5 rounded-lg border border-border bg-muted/40 p-6 text-center">
        <AlertCircle className="h-8 w-8 text-muted-foreground" />
        <p className="text-sm font-medium text-foreground">
          This video can&apos;t be played
        </p>
        <p className="max-w-sm text-xs text-muted-foreground">{fetchError}</p>
        {unplayableNote && (
          <p className="max-w-sm text-xs text-muted-foreground">
            {unplayableNote}
          </p>
        )}
        <div className="mt-1 flex flex-wrap justify-center gap-2">
          {canRetry && (
            <Button variant="outline" size="sm" onClick={onRetry}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              Retry
            </Button>
          )}
          {url && (
            <Button variant="ghost" size="sm" asChild>
              <a href={url} target="_blank" rel="noopener noreferrer">
                Open in new tab
                <ExternalLink className="ml-1.5 h-3.5 w-3.5" aria-hidden />
              </a>
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (url) {
    return (
      <video
        ref={videoRef}
        src={url}
        aria-label={title}
        controls
        autoPlay
        preload="metadata"
        controlsList="nodownload"
        className="w-full rounded-lg bg-black aspect-video"
        onTimeUpdate={(event) => {
          if (event.currentTarget.currentTime > 0) {
            savedTimeRef.current = event.currentTarget.currentTime;
          }
        }}
        onLoadedMetadata={() => {
          onVideoLoaded();
          if (videoRef.current) {
            if (savedTimeRef.current > 0) {
              videoRef.current.currentTime = savedTimeRef.current;
            }
            videoRef.current.playbackRate = playbackSpeed;
          }
        }}
        onCanPlay={onVideoCanPlay}
        onError={onVideoError}
      >
        {captionTracks.map((track) => (
          <track
            key={track.src}
            kind="captions"
            srcLang={track.srcLang}
            label={track.label}
            src={track.src}
          />
        ))}
      </video>
    );
  }

  if (isLoadingUrl) {
    return (
      <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 rounded-lg bg-black text-white">
        <Loader2 className="h-8 w-8 animate-spin text-white/80" />
        <p className="text-xs text-white/70">
          Preparing secure video stream...
        </p>
      </div>
    );
  }

  return (
    <div className="flex aspect-video w-full items-center justify-center rounded-lg bg-muted text-sm text-muted-foreground">
      Playback URL unavailable.
    </div>
  );
}

interface MediaPlayerProps {
  /** Names the video for assistive technology. */
  readonly title: string;
  /** A URL already in hand; without one, the player fetches on mount. */
  readonly initialUrl?: string | null;
  /** A fresh playback URL; throw `PlaybackRefusal` for a refusal with fixed copy. */
  readonly fetchPlaybackUrl: (signal: AbortSignal) => Promise<string>;
  readonly captionTracks?: readonly CaptionTrack[];
  /** Controls beside the speed picker, given the URL now playing. */
  readonly renderActions?: (state: {
    url: string | null;
    failed: boolean;
  }) => ReactNode;
  /** A line under the unplayable error (a source that failed twice), never under a refusal. */
  readonly unplayableNote?: ReactNode;
}

/**
 * Plays one video from an expiring presigned URL. A failed or stalled source
 * gets one fresh URL and resumes where the viewer was; a second failure in a
 * row shows the error. Mount it per video (a `key`), so a switch starts clean.
 */
export function MediaPlayer({
  title,
  initialUrl = null,
  fetchPlaybackUrl,
  captionTracks = [],
  renderActions,
  unplayableNote,
}: MediaPlayerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const savedTimeRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const [fetchedUrl, setFetchedUrl] = useState<string | null>(null);
  const [isLoadingUrl, setIsLoadingUrl] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [unplayable, setUnplayable] = useState(false);
  const [canRetry, setCanRetry] = useState(true);
  const [playbackSpeed, setPlaybackSpeed] = useState<PlaybackSpeed>(1);
  const [retriedOnError, setRetriedOnError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loadedAttempt, setLoadedAttempt] = useState<number | null>(null);

  // Latest-value refs, synced before the effects that read them.
  const fetchRef = useRef(fetchPlaybackUrl);
  const initialUrlRef = useRef(initialUrl);
  useEffect(() => {
    fetchRef.current = fetchPlaybackUrl;
    initialUrlRef.current = initialUrl;
  }, [fetchPlaybackUrl, initialUrl]);

  /** Fetches a fresh link; answers false when a newer request replaced this one. */
  const refreshUrl = useCallback(async (): Promise<boolean> => {
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsLoadingUrl(true);
    setFetchError(null);
    setUnplayable(false);
    setCanRetry(true);
    try {
      const next = await fetchRef.current(controller.signal);
      if (controller.signal.aborted) return false;
      setFetchedUrl(next);
    } catch (err) {
      if (controller.signal.aborted) return false;
      if (err instanceof DOMException && err.name === "AbortError") {
        return false;
      }
      setCanRetry(!(err instanceof PlaybackRefusal) || err.retryable);
      setFetchError(
        err instanceof Error && !(err instanceof TypeError)
          ? err.message
          : friendlyFileError("NETWORK").description,
      );
    } finally {
      if (abortControllerRef.current === controller) {
        setIsLoadingUrl(false);
      }
    }
    return !controller.signal.aborted;
  }, []);

  useEffect(() => {
    if (!initialUrlRef.current) void refreshUrl();
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [refreshUrl]);

  const url = fetchedUrl ?? initialUrl;

  /** One fresh URL and reload per failure; a second failure shows the error state. */
  const failPlayback = useCallback(() => {
    // A source that failed before its metadata reads 0: keep the position the viewer last reached.
    const at = videoRef.current?.currentTime ?? 0;
    if (at > 0) savedTimeRef.current = at;
    if (retriedOnError) {
      setFetchError(friendlyFileError("MEDIA_UNPLAYABLE").description);
      setUnplayable(true);
      return;
    }
    setRetriedOnError(true);
    void refreshUrl().then((current) => {
      if (current) setAttempt((a) => a + 1);
    });
  }, [retriedOnError, refreshUrl]);

  // Reload per attempt: a retried URL may be identical, so the src alone would not reload.
  useEffect(() => {
    if (attempt > 0) videoRef.current?.load();
  }, [attempt]);

  // A source that never reaches its metadata (stalled or unreachable) counts as a failure.
  useEffect(() => {
    if (!url || fetchError || isLoadingUrl) return;
    if (loadedAttempt === attempt) return;
    const timer = setTimeout(failPlayback, PLAYBACK_STALL_MS);
    return () => clearTimeout(timer);
  }, [url, fetchError, isLoadingUrl, loadedAttempt, attempt, failPlayback]);

  const handleSpeedChange = (speed: PlaybackSpeed) => {
    setPlaybackSpeed(speed);
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  };

  return (
    <div className="space-y-4">
      <PlayerViewport
        title={title}
        url={url}
        isLoadingUrl={isLoadingUrl}
        fetchError={fetchError}
        unplayableNote={unplayable ? unplayableNote : null}
        canRetry={canRetry}
        captionTracks={captionTracks}
        videoRef={videoRef}
        savedTimeRef={savedTimeRef}
        playbackSpeed={playbackSpeed}
        onRetry={() => {
          setRetriedOnError(false);
          void refreshUrl().then((current) => {
            if (current) setAttempt((a) => a + 1);
          });
        }}
        onVideoCanPlay={() => {
          setRetriedOnError(false);
        }}
        onVideoLoaded={() => setLoadedAttempt(attempt)}
        onVideoError={failPlayback}
      />

      <div className="flex flex-wrap items-center justify-between gap-3">
        <fieldset
          aria-label="Playback speed"
          className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
        >
          <span className="mr-1 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
            <Gauge className="h-3.5 w-3.5" />
            Speed:
          </span>
          {PLAYBACK_SPEEDS.map((speed) => (
            <Button
              key={speed}
              type="button"
              size="sm"
              variant={playbackSpeed === speed ? "default" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => handleSpeedChange(speed)}
            >
              {speed}x
            </Button>
          ))}
        </fieldset>
        {renderActions && (
          <div className="flex flex-wrap items-center gap-2">
            {renderActions({ url, failed: fetchError !== null })}
          </div>
        )}
      </div>
    </div>
  );
}
