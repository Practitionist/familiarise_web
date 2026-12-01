"use client";

import Image from "next/image";
import { useCallback, useState, type ReactNode } from "react";
import { Loader2, Trash2 } from "lucide-react";

import { AvatarEditor } from "@/components/dashboard/account/AccountDetailsSection";
import { Button } from "@/components/ui/button";
import { UploadDropzone } from "@/components/uploads/UploadDropzone";
import { UploadRow } from "@/components/uploads/UploadRow";
import {
  useSingleUpload,
  type SingleUploadFailure,
  type SingleUploadProgress,
} from "@/components/uploads/useSingleUpload";
import { useToast } from "@/hooks/use-toast";
import { ApiResponseError, errorMessageFromBody } from "@/lib/fetch-helpers";
import { uploadImage } from "@/lib/storage/image-upload-client";
import {
  IMAGE_TARGET_POLICY,
  imageAcceptAttr,
  type ImageSubject,
} from "@/lib/storage/image-upload-policy";
import {
  INTRO_VIDEO_CONTENT_TYPE,
  INTRO_VIDEO_MAX_BYTES,
  INTRO_VIDEO_MAX_SECONDS,
} from "@/lib/profiles/intro-video-contract";
import {
  IntroVideoUploadError,
  removeIntroVideo,
  uploadIntroVideo,
} from "@/lib/profiles/intro-video-client";

const MB = 1024 * 1024;

/** Image refusals a retry of the same file can get past. */
const RETRYABLE_IMAGE_CODES = new Set([
  "IMAGE_NOT_UPLOADED",
  "STORAGE_UNAVAILABLE",
  "SERVER_ERROR",
]);

function classifyImageError(error: unknown): SingleUploadFailure {
  if (error instanceof ApiResponseError) {
    return {
      message: error.message,
      retryable: RETRYABLE_IMAGE_CODES.has(error.code ?? "SERVER_ERROR"),
    };
  }
  return { message: "Couldn't save the image. Try again.", retryable: true };
}

function classifyVideoError(error: unknown): SingleUploadFailure {
  if (error instanceof IntroVideoUploadError) {
    return { message: error.message, retryable: error.retryable };
  }
  return { message: "Couldn't save the video. Try again.", retryable: true };
}

/** `m:ss` for a duration in whole seconds. */
function formatVideoDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

async function deleteRequest(url: string): Promise<void> {
  const res = await fetch(url, { method: "DELETE" });
  if (res.ok) return;
  const body: unknown = await res.json().catch(() => null);
  throw new Error(errorMessageFromBody(body, "That didn't go through."));
}

function MediaPanel({
  title,
  description,
  children,
}: Readonly<{ title: string; description: string; children: ReactNode }>) {
  return (
    <section aria-label={title} className="space-y-3 rounded-lg bg-zinc-50 p-6">
      <div>
        <h3 className="text-lg font-semibold">{title}</h3>
        <p className="text-sm text-zinc-600">{description}</p>
      </div>
      {children}
    </section>
  );
}

/** Upload, replace and remove for one public image target, with its preview. */
function ImageTargetUploader({
  subject,
  title,
  description,
  current,
  removeUrl,
  preview,
  onChange,
}: Readonly<{
  subject: ImageSubject;
  title: string;
  description: string;
  current: string | null;
  removeUrl: string;
  preview: (src: string, label: string) => ReactNode;
  onChange: (url: string | null) => void;
}>) {
  const { toast } = useToast();
  const [removing, setRemoving] = useState(false);
  const { target } = subject;
  const upload = useCallback(
    (file: File, progress: (p: SingleUploadProgress) => void) =>
      uploadImage(subject, file, (p) => {
        if (p.kind === "uploading") {
          progress({ state: "uploading", percent: p.percent });
        } else if (p.kind === "checking") {
          progress({ state: "checking" });
        }
      }),
    [subject],
  );
  const { row, busy, start, retry, clear } = useSingleUpload({
    upload,
    classify: classifyImageError,
    onDone: onChange,
  });

  const remove = async () => {
    setRemoving(true);
    try {
      await deleteRequest(removeUrl);
      clear();
      onChange(null);
      toast({ title: `${title} removed` });
    } catch (error) {
      toast({
        title: `Couldn't remove the ${title.toLowerCase()}`,
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setRemoving(false);
    }
  };

  const maxMb = Math.round(IMAGE_TARGET_POLICY[target].maxBytes / MB);
  return (
    <MediaPanel title={title} description={description}>
      {current ? (
        preview(current, `Current ${title.toLowerCase()}`)
      ) : (
        <p className="text-sm text-muted-foreground">
          No {title.toLowerCase()} yet.
        </p>
      )}
      <UploadDropzone
        label={
          current
            ? `Replace the ${title.toLowerCase()}`
            : `Upload a ${title.toLowerCase()}`
        }
        hint={`JPEG, PNG or WebP, up to ${maxMb} MB.`}
        accept={imageAcceptAttr(target)}
        disabled={busy || removing}
        onFiles={([file]) => void start(file)}
      />
      {row && (
        <UploadRow
          row={row}
          // No retry while a removal is pending: the two would race to set the shown media.
          onRetry={removing ? undefined : retry}
          onRemove={clear}
        />
      )}
      {current && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || removing}
          onClick={() => void remove()}
          aria-label={`Remove the ${title.toLowerCase()}`}
        >
          {removing ? (
            <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
          ) : (
            <Trash2 className="mr-1.5 h-4 w-4" />
          )}
          Remove
        </Button>
      )}
    </MediaPanel>
  );
}

interface IntroVideoValue {
  url: string;
  durationSeconds: number | null;
}

/** Upload, replace and remove for the intro video, with a player preview and its length. */
function IntroVideoUploader({
  current,
  onChange,
}: Readonly<{
  current: IntroVideoValue | null;
  onChange: (video: IntroVideoValue | null) => void;
}>) {
  const { toast } = useToast();
  const [removing, setRemoving] = useState(false);
  const upload = useCallback(
    (file: File, progress: (p: SingleUploadProgress) => void) =>
      uploadIntroVideo(file, (stage) => {
        if (stage.kind === "uploading") {
          progress({ state: "uploading", percent: stage.percent });
        } else {
          progress({ state: stage.kind });
        }
      }),
    [],
  );
  const { row, busy, start, retry, clear } = useSingleUpload({
    upload,
    classify: classifyVideoError,
    onDone: onChange,
  });

  const remove = async () => {
    setRemoving(true);
    try {
      await removeIntroVideo();
      clear();
      onChange(null);
      toast({ title: "Intro video removed" });
    } catch (error) {
      toast({
        title: "Couldn't remove the intro video",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setRemoving(false);
    }
  };

  return (
    <MediaPanel
      title="Intro video"
      description={`A short MP4 learners can play on your profile: H.264 video, up to ${INTRO_VIDEO_MAX_SECONDS / 60} minutes and ${INTRO_VIDEO_MAX_BYTES / MB} MB.`}
    >
      {current ? (
        <div className="space-y-1">
          <video
            src={current.url}
            controls
            playsInline
            preload="metadata"
            className="aspect-video w-full max-w-md rounded-lg bg-black"
            aria-label="Current intro video"
          />
          {current.durationSeconds !== null && (
            <p className="text-xs text-muted-foreground">
              Length {formatVideoDuration(current.durationSeconds)}
            </p>
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No intro video yet.</p>
      )}
      <UploadDropzone
        label={current ? "Replace the intro video" : "Upload an intro video"}
        hint={`MP4 (H.264), up to ${INTRO_VIDEO_MAX_SECONDS / 60} minutes and ${INTRO_VIDEO_MAX_BYTES / MB} MB.`}
        accept={INTRO_VIDEO_CONTENT_TYPE}
        disabled={busy || removing}
        onFiles={([file]) => void start(file)}
      />
      {row && (
        <UploadRow
          row={row}
          // No retry while a removal is pending: the two would race to set the shown media.
          onRetry={removing ? undefined : retry}
          onRemove={clear}
        />
      )}
      {current && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || removing}
          onClick={() => void remove()}
          aria-label="Remove the intro video"
        >
          {removing ? (
            <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
          ) : (
            <Trash2 className="mr-1.5 h-4 w-4" />
          )}
          Remove
        </Button>
      )}
    </MediaPanel>
  );
}

export interface ProfileMediaValues {
  consultantProfileId: string;
  name: string;
  avatar: string | null;
  displayImage: string | null;
  coverImage: string | null;
  introVideo: IntroVideoValue | null;
}

export type ProfileMediaChange =
  | { field: "avatar" | "displayImage" | "coverImage"; value: string | null }
  | { field: "introVideo"; value: IntroVideoValue | null };

/**
 * The four profile media uploaders: avatar, square display image, wide cover
 * image and intro video. Each saves on its own; `onChange` hears every change.
 */
export function ProfileMediaSection({
  values,
  onChange,
}: Readonly<{
  values: ProfileMediaValues;
  onChange: (change: ProfileMediaChange) => void;
}>) {
  const displaySubject = { target: "DISPLAY_IMAGE" } as const;
  const coverSubject = {
    target: "CONSULTANT_COVER",
    consultantProfileId: values.consultantProfileId,
  } as const;
  return (
    <div>
      <h2 className="mb-3 text-2xl font-bold">Photos and video</h2>
      <p className="mb-8 text-sm text-zinc-600">
        What learners see first on your profile and on Explore.
      </p>
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
        <MediaPanel
          title="Profile photo"
          description="Your round avatar across the app."
        >
          <AvatarEditor
            image={values.avatar}
            name={values.name}
            onChange={(value) => onChange({ field: "avatar", value })}
          />
        </MediaPanel>
        <ImageTargetUploader
          subject={displaySubject}
          title="Display image"
          description="Shown square on Explore cards and your profile. Crop it square before uploading for the best fit."
          current={values.displayImage}
          removeUrl="/api/user/profile-display-image"
          onChange={(value) => onChange({ field: "displayImage", value })}
          preview={(src, label) => (
            <div className="relative h-40 w-40 overflow-hidden rounded-xl ring-4 ring-muted">
              <Image
                src={src}
                alt={label}
                fill
                sizes="160px"
                className="object-cover"
              />
            </div>
          )}
        />
        <ImageTargetUploader
          subject={coverSubject}
          title="Cover image"
          description="The wide banner across the top of your profile. A 4:1 image fits best."
          current={values.coverImage}
          removeUrl="/api/consultant/cover-image"
          onChange={(value) => onChange({ field: "coverImage", value })}
          preview={(src, label) => (
            <div className="relative aspect-[4/1] w-full overflow-hidden rounded-lg bg-muted">
              <Image
                src={src}
                alt={label}
                fill
                sizes="(min-width: 1024px) 40vw, 100vw"
                className="object-cover"
              />
            </div>
          )}
        />
        <IntroVideoUploader
          current={values.introVideo}
          onChange={(value) => onChange({ field: "introVideo", value })}
        />
      </div>
    </div>
  );
}
