"use client";

import { useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Upload } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { UploadDropzone } from "@/components/uploads/UploadDropzone";
import { UploadRow } from "@/components/uploads/UploadRow";
import {
  useMultipartUpload,
  type StartedUpload,
  type UploadVerdict,
} from "@/components/uploads/useMultipartUpload";
import { friendlyFileError } from "@/lib/documents/file-errors";
import { recordingKeys } from "@/lib/documents/query-keys";
import {
  checkLocalVideo,
  openUpload,
  readUpload,
  recordingUploadPath,
  UploadRequestError,
  verifyUpload,
} from "@/lib/storage/multipart-client";
import { uploadRejectCopy } from "@/lib/storage/multipart-contract";
import type { UploadSlot } from "@/lib/stream/recording-upload-contract";
import { useZonedFormat } from "@/lib/time/zoned-format";
import { useToast } from "@/hooks/use-toast";

/** Refusals the host can do nothing about here: no line, no button. */
const SILENT = new Set([
  "FORBIDDEN",
  "RECORDING_NOT_ENABLED",
  "SESSION_NOT_HELD",
  "SESSION_NOT_ENDED",
]);

async function verifyRecording(path: string): Promise<UploadVerdict> {
  const result = await verifyUpload(path);
  return result.status === "DONE"
    ? { status: "done" }
    : { status: "rejected", message: uploadRejectCopy(result.reason) };
}

/** Opens the session's upload, or answers the host's own live one; the hook resumes that only for the same file. */
async function openRecording(
  occurrenceId: string,
  file: File,
  attested: boolean,
  contentFingerprint: string,
): Promise<StartedUpload> {
  try {
    const session = await openUpload({
      occurrenceId,
      originalName: file.name,
      sizeBytes: file.size,
      attested,
      contentFingerprint,
    });
    return { path: recordingUploadPath(session.id), session, joined: false };
  } catch (error) {
    const own =
      error instanceof UploadRequestError &&
      error.code === "UPLOAD_IN_PROGRESS" &&
      typeof error.fields.uploadId === "string"
        ? error.fields.uploadId
        : null;
    if (!own) throw error;
    const path = recordingUploadPath(own);
    return { path, session: await readUpload(path), joined: true };
  }
}

/** Whether the session's row shows the control or a refusal line at all. */
export const uploadSlotVisible = (slot: UploadSlot) =>
  slot.liveUploadId !== null ||
  slot.refusal === null ||
  !SILENT.has(slot.refusal);

/**
 * "Upload a recording" for one ended session: the dialog states the limits and
 * carries the group attestation or the 1:1 consent note, and the row below
 * tracks the server-backed upload, so a reload shows it resumable.
 */
export function RecordingUploadControl({
  appointmentId,
  slot,
}: Readonly<{ appointmentId: string; slot: UploadSlot }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const format = useZonedFormat();
  const attestId = useId();
  const resumeInput = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [attested, setAttested] = useState(false);
  const group = slot.regime === "ACKNOWLEDGE";

  const upload = useMultipartUpload({
    livePath: slot.liveUploadId ? recordingUploadPath(slot.liveUploadId) : null,
    verify: verifyRecording,
    onDone: () => {
      toast({
        title: "Recording added",
        description: "It's on this session now.",
      });
      void queryClient.invalidateQueries({
        queryKey: recordingKeys.appointment(appointmentId),
      });
      void queryClient.invalidateQueries({
        queryKey: recordingKeys.library(),
      });
    },
  });
  const { row } = upload;

  if (!row && slot.refusal && !slot.liveUploadId) {
    if (SILENT.has(slot.refusal)) return null;
    return (
      <p className="text-xs text-muted-foreground">
        {friendlyFileError(slot.refusal).description}
      </p>
    );
  }

  return (
    <div className="space-y-2">
      {!row && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7"
          onClick={() => setOpen(true)}
        >
          <Upload className="mr-1.5 h-3.5 w-3.5" aria-hidden />
          Upload a recording
        </Button>
      )}
      {row && (
        <UploadRow
          row={row}
          onPause={upload.pause}
          onResume={() =>
            upload.hasFile ? void upload.resume() : resumeInput.current?.click()
          }
          onCancel={() => void upload.cancel()}
          onRetry={() => void upload.retry()}
          // Remove gives an unfinished session back to the server; Dismiss only clears a finished row.
          onRemove={() => void upload.cancel()}
          onDismiss={upload.remove}
        />
      )}
      <input
        ref={resumeInput}
        type="file"
        accept="video/mp4"
        tabIndex={-1}
        aria-hidden
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void upload.resume(file);
        }}
      />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Upload a recording</DialogTitle>
            <DialogDescription>
              An MP4 file with H.264 video, up to 2 GB. It goes straight to
              storage and can resume if the connection drops.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <p className="text-xs text-muted-foreground">
              {slot.uploadedCount} of {slot.uploadLimit} uploaded recordings for
              this session.
              {slot.addUntil &&
                ` You can add one until ${format(slot.addUntil, "d MMM yyyy")}, when this session's recordings are deleted.`}
            </p>
            {slot.hasRecording && (
              <p
                role="note"
                className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300"
              >
                This session already has a recording. Yours is added as another
                part.
              </p>
            )}
            {group ? (
              <div className="flex items-start gap-2">
                <Checkbox
                  id={attestId}
                  checked={attested}
                  onCheckedChange={(v) => setAttested(v === true)}
                />
                <Label htmlFor={attestId} className="text-sm leading-snug">
                  Everyone on this recording was told it was being recorded.
                </Label>
              </div>
            ) : null}
            {group && !attested && (
              <p className="text-xs text-muted-foreground">
                Tick the box to choose a file: a group recording can be added
                only if everyone on it was told.
              </p>
            )}
            {!group && (
              <p className="text-xs text-muted-foreground">
                The learner agreed to recording in the session lobby, so you can
                add this session&apos;s recording.
              </p>
            )}
            <UploadDropzone
              label="Choose or drop the MP4"
              hint="MP4 (H.264 video, AAC audio) · up to 2 GB"
              accept="video/mp4"
              disabled={group && !attested}
              onFiles={([file]) => {
                if (!file) return;
                setOpen(false);
                void upload.start(file, async (picked) => {
                  await checkLocalVideo(picked);
                  return (fingerprint) =>
                    openRecording(
                      slot.occurrenceId,
                      picked,
                      group ? attested : false,
                      fingerprint,
                    );
                });
              }}
            />
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  );
}
