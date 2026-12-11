"use client";

import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  FileActionError,
  friendlyErrorFromResponse,
  friendlyFileError,
} from "@/lib/documents/file-errors";
import { recordingKeys } from "@/lib/documents/query-keys";
import {
  RECORDING_SOURCE_NONE,
  recordingSourceBody,
  recordingSourceOptionLabel,
  recordingSourceUrl,
  recordingSourceViewSchema,
  type RecordingSourceKind,
  type RecordingSourceView,
} from "@/lib/stream/recording-sharing-contract";

async function fetchSource(url: string): Promise<RecordingSourceView | null> {
  const res = await fetch(url);
  // Only the plan's owner manages the pin; anyone else sees no control.
  if (res.status === 403 || res.status === 404) return null;
  if (!res.ok) throw new FileActionError(await friendlyErrorFromResponse(res));
  return recordingSourceViewSchema.parse(await res.json());
}

/** "Share recordings from" on a batch's or run's Recordings page, for the plan owner. */
export function RecordingSourcePicker({
  appointmentId,
  kind,
  instanceId,
}: Readonly<{
  appointmentId: string;
  kind: RecordingSourceKind;
  instanceId: string;
}>) {
  const id = useId();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const url = recordingSourceUrl(kind, instanceId);
  const queryKey = [...recordingKeys.appointment(appointmentId), "source"];
  const { data, error, refetch, isFetching } = useQuery({
    queryKey,
    queryFn: () => fetchSource(url),
    staleTime: 30_000,
  });
  // A load that failed is shown with Retry; only a successful answer can hide the control.
  if (error && data === undefined) {
    const copy =
      error instanceof FileActionError
        ? error.message
        : friendlyFileError("SERVER_ERROR").description;
    return (
      <Alert variant="destructive">
        <AlertTitle>Share recordings from</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center gap-2">
          <span>{copy}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7"
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  // A plan with no other run that has held a session has nothing to offer.
  if (!data || (data.options.length === 0 && !data.sourceId)) return null;

  const unit = kind === "class" ? "batch" : "run";
  const save = async (value: string) => {
    setSaving(true);
    try {
      let res: Response;
      try {
        res = await fetch(url, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(recordingSourceBody(value)),
        });
      } catch {
        throw new FileActionError(friendlyFileError("NETWORK"));
      }
      if (!res.ok) {
        throw new FileActionError(await friendlyErrorFromResponse(res));
      }
      await queryClient.invalidateQueries({
        queryKey: recordingKeys.appointment(appointmentId),
      });
      toast({
        title:
          value === RECORDING_SOURCE_NONE
            ? "Sharing turned off"
            : "Recording source saved",
      });
    } catch (error) {
      const copy =
        error instanceof FileActionError
          ? { title: error.title, description: error.message }
          : friendlyFileError("SERVER_ERROR");
      toast({ ...copy, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-1.5 rounded-xl border border-border bg-card px-4 py-3">
      <Label htmlFor={id} className="text-sm font-medium">
        Share recordings from
      </Label>
      <p className="text-xs text-muted-foreground">
        Learners in this {unit} watch the chosen {unit}&apos;s recording of a
        session whenever this {unit} has none of its own, even before the
        session takes place.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={data.sourceId ?? RECORDING_SOURCE_NONE}
          onValueChange={(value) => void save(value)}
          disabled={saving}
        >
          <SelectTrigger id={id} className="h-8 w-full max-w-sm text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={RECORDING_SOURCE_NONE}>
              Don&apos;t share
            </SelectItem>
            {data.options.map((option) => (
              <SelectItem key={option.id} value={option.id}>
                {recordingSourceOptionLabel(option)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {data.sourceId && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8"
            disabled={saving}
            onClick={() => void save(RECORDING_SOURCE_NONE)}
          >
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}
