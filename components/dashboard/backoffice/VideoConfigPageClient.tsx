"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { RowsLoading } from "@/components/dashboard/backoffice/record-parts";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
  callTargetResolution: "Video in calls",
  screenshareTargetResolution: "Screen sharing",
  recordingQuality: "Recordings",
};
const FIELD_KEYS: (keyof PlatformVideoConfig)[] = [
  "callTargetResolution",
  "screenshareTargetResolution",
  "recordingQuality",
];

async function fetchVideoConfig(): Promise<PlatformVideoConfig> {
  const res = await fetch(VIDEO_CONFIG_API);
  if (!res.ok) throw new Error("The settings could not be loaded");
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
    refusal.success
      ? refusal.data.error
      : "The settings were not saved. Try again.",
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
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value}
        onValueChange={(next) => {
          const match = options.find((option) => option === next);
          if (match) onChange(match);
        }}
      >
        <SelectTrigger id={id} className="min-h-10 max-w-xs">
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
      <p className="text-[13px] text-muted-foreground">{hints[value]}</p>
    </div>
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
      <div className="space-y-5 p-4 sm:p-5">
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
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border p-4 sm:p-5">
        <output className="text-sm text-muted-foreground">
          {saved
            ? "Saved. New calls use it."
            : "A call that is going on keeps what it has."}
        </output>
        <ConfirmDialog
          trigger={
            <Button className="min-h-10" disabled={!dirty}>
              Save
            </Button>
          }
          title="Change call quality?"
          description="New calls and calls opened again use it. A call that is going on keeps what it has."
          confirmLabel="Save it"
          requireReason={{}}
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
      </div>
    </>
  );
}

/** How sharp calls and recordings are, which sets what we pay for each minute. */
export default function VideoConfigPageClient() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: QUERY_KEY, queryFn: fetchVideoConfig });

  let body = <RowsLoading rows={3} />;
  if (query.data)
    body = (
      <VideoConfigForm
        current={query.data}
        onSaved={() =>
          void queryClient.invalidateQueries({ queryKey: QUERY_KEY })
        }
      />
    );
  else if (query.isError)
    body = (
      <ErrorState
        title="The settings could not be loaded"
        onRetry={() => void query.refetch()}
      />
    );

  return (
    <div className="max-w-4xl">
      <Panel title="Call quality">
        <p className="border-b border-border px-4 py-3 text-sm text-muted-foreground sm:px-5">
          Sharper video costs us more for each minute. The usual setting is{" "}
          {DEFAULT_VIDEO_CONFIG.callTargetResolution} calls,{" "}
          {DEFAULT_VIDEO_CONFIG.screenshareTargetResolution} screen sharing and{" "}
          {DEFAULT_VIDEO_CONFIG.recordingQuality} recordings.
        </p>
        {body}
      </Panel>
    </div>
  );
}
