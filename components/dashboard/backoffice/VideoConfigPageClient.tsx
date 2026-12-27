"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  CALL_RESOLUTIONS,
  DEFAULT_VIDEO_CONFIG,
  RECORDING_QUALITIES,
  SCREENSHARE_RESOLUTIONS,
  storedVideoConfigSchema,
  VIDEO_COST_HINTS,
  type PlatformVideoConfig,
} from "@/lib/stream/video-quality";

const QUERY_KEY = ["admin-video-config"];
const VIDEO_CONFIG_API = "/api/admin/video-config";

const configResponseSchema = z.object({ config: storedVideoConfigSchema });
const refusalSchema = z.object({ error: z.string() });

const FIELD_LABEL: Record<keyof PlatformVideoConfig, string> = {
  callTargetResolution: "Call video",
  screenshareTargetResolution: "Screen share",
  recordingQuality: "Recording",
};
const FIELD_KEYS: (keyof PlatformVideoConfig)[] = [
  "callTargetResolution",
  "screenshareTargetResolution",
  "recordingQuality",
];

async function fetchVideoConfig(): Promise<PlatformVideoConfig> {
  const res = await fetch(VIDEO_CONFIG_API);
  if (!res.ok) throw new Error("Failed to load video quality settings");
  return configResponseSchema.parse(await res.json()).config;
}

/** Saves the edited fields with the reason; a refusal throws with the route's own words. */
async function saveVideoConfig(
  patch: Partial<PlatformVideoConfig>,
  reason: string,
): Promise<void> {
  const res = await fetch(VIDEO_CONFIG_API, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...patch, reason }),
  });
  if (res.ok) return;
  const refusal = refusalSchema.safeParse(await res.json().catch(() => null));
  throw new Error(
    refusal.success ? refusal.data.error : "Failed to update video quality",
  );
}

// Only edited fields go out, so a stale draft cannot revert another editor's change.
function changedFields(
  draft: PlatformVideoConfig,
  current: PlatformVideoConfig,
): Partial<PlatformVideoConfig> {
  const patch: Partial<PlatformVideoConfig> = {};
  if (draft.callTargetResolution !== current.callTargetResolution) {
    patch.callTargetResolution = draft.callTargetResolution;
  }
  if (draft.recordingQuality !== current.recordingQuality) {
    patch.recordingQuality = draft.recordingQuality;
  }
  if (
    draft.screenshareTargetResolution !== current.screenshareTargetResolution
  ) {
    patch.screenshareTargetResolution = draft.screenshareTargetResolution;
  }
  return patch;
}

/** Each changed setting in words: "Call video: from 720p to 1080p". */
export function describeVideoChanges(
  current: PlatformVideoConfig,
  draft: PlatformVideoConfig,
): string[] {
  return FIELD_KEYS.filter((key) => draft[key] !== current[key]).map(
    (key) => `${FIELD_LABEL[key]}: from ${current[key]} to ${draft[key]}`,
  );
}

interface FieldProps<T extends string> {
  id: string;
  label: string;
  options: readonly T[];
  value: T;
  hints: Record<T, string>;
  onChange: (value: T) => void;
}

function QualityField<T extends string>({
  id,
  label,
  options,
  value,
  hints,
  onChange,
}: Readonly<FieldProps<T>>) {
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value}
        onValueChange={(next) => {
          const match = options.find((option) => option === next);
          if (match) onChange(match);
        }}
      >
        <SelectTrigger id={id} className="max-w-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-sm text-muted-foreground">{hints[value]}</p>
    </div>
  );
}

function VideoConfigSkeleton() {
  return (
    <output aria-busy="true" className="block space-y-6">
      <span className="sr-only">Loading…</span>
      {FIELD_KEYS.map((key) => (
        <div key={key} className="space-y-2">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-9 max-w-xs" />
          <Skeleton className="h-4 w-80 max-w-full" />
        </div>
      ))}
      <Skeleton className="h-9 w-20" />
    </output>
  );
}

/** The three quality settings and Save, which stays off until a value differs from what was loaded. */
function VideoConfigForm({
  current,
  onSaved,
}: Readonly<{ current: PlatformVideoConfig; onSaved: () => void }>) {
  const [draft, setDraft] = useState(current);
  const [saved, setSaved] = useState(false);
  // A refetch after a save, or another editor's change, replaces the draft.
  useEffect(() => {
    setDraft(current);
  }, [current]);

  const patch = changedFields(draft, current);
  const changes = describeVideoChanges(current, draft);
  const dirty = changes.length > 0;
  const edit = (next: Partial<PlatformVideoConfig>) => {
    setSaved(false);
    setDraft({ ...draft, ...next });
  };

  return (
    <>
      <QualityField
        id="call-resolution"
        label={FIELD_LABEL.callTargetResolution}
        options={CALL_RESOLUTIONS}
        value={draft.callTargetResolution}
        hints={VIDEO_COST_HINTS.call}
        onChange={(callTargetResolution) => edit({ callTargetResolution })}
      />
      <QualityField
        id="screenshare-resolution"
        label={FIELD_LABEL.screenshareTargetResolution}
        options={SCREENSHARE_RESOLUTIONS}
        value={draft.screenshareTargetResolution}
        hints={VIDEO_COST_HINTS.screenshare}
        onChange={(screenshareTargetResolution) =>
          edit({ screenshareTargetResolution })
        }
      />
      <QualityField
        id="recording-quality"
        label={FIELD_LABEL.recordingQuality}
        options={RECORDING_QUALITIES}
        value={draft.recordingQuality}
        hints={VIDEO_COST_HINTS.recording}
        onChange={(recordingQuality) => edit({ recordingQuality })}
      />
      {saved && (
        <output className="block text-sm text-muted-foreground">
          Video quality updated. New and reopened calls use it.
        </output>
      )}
      <ConfirmDialog
        trigger={<Button disabled={!dirty}>Save</Button>}
        title="Change video quality?"
        description="New and reopened calls use the new quality. Calls already running keep theirs."
        confirmLabel="Save"
        requireReason={{ label: "Reason" }}
        onConfirm={async ({ reason }) => {
          await saveVideoConfig(patch, reason ?? "");
          setSaved(true);
          onSaved();
        }}
      >
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {changes.map((change) => (
            <li key={change}>{change}</li>
          ))}
        </ul>
      </ConfirmDialog>
    </>
  );
}

export default function VideoConfigPageClient({
  embedded = false,
}: Readonly<{
  /** Inside a tab of a page that already has the title. */
  embedded?: boolean;
}>) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: fetchVideoConfig });

  return (
    <>
      {embedded ? (
        <p className="text-sm text-muted-foreground">
          Applies to calls created or reopened after a change; calls already
          running keep their quality.
        </p>
      ) : (
        <PageHeader
          title="Call quality"
          description="Applies to calls created or reopened after a change; calls already running keep their quality."
        />
      )}
      <DashboardContent>
        <Card className="max-w-3xl">
          <CardHeader>
            <CardTitle className="text-base">Quality and cost</CardTitle>
            <CardDescription>
              Higher quality raises the per-minute video bill. Defaults are{" "}
              {DEFAULT_VIDEO_CONFIG.callTargetResolution} calls,{" "}
              {DEFAULT_VIDEO_CONFIG.recordingQuality} recordings and{" "}
              {DEFAULT_VIDEO_CONFIG.screenshareTargetResolution} screen share.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {query.isPending && <VideoConfigSkeleton />}
            {query.isError && (
              <ErrorState
                title="The current settings could not load"
                onRetry={() => void query.refetch()}
              />
            )}
            {query.data && (
              <VideoConfigForm
                current={query.data}
                onSaved={() =>
                  void queryClient.invalidateQueries({ queryKey: QUERY_KEY })
                }
              />
            )}
          </CardContent>
        </Card>
      </DashboardContent>
    </>
  );
}
