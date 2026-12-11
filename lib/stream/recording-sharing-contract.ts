import * as z from "zod";

/**
 * The wire contract of a batch's or run's recording source
 * (`/api/bookings/{classes|webinars}/[id]/recording-source`), shared by the
 * routes and the host's picker. Client-safe.
 */

export const RECORDING_SOURCE_NONE = "none";

/** `null` clears the pin. */
export const recordingSourceBodySchema = z
  .object({ sourceId: z.string().min(1).max(64).nullable() })
  .strict();
export type RecordingSourceBody = z.infer<typeof recordingSourceBodySchema>;

export const recordingSourceOptionSchema = z.object({
  id: z.string(),
  /** "Batch that started 3 Oct 2026, 10:00 am" for a class, "Run that started …" for a webinar. */
  label: z.string(),
  /** Sessions with a recording a pin would share. */
  recordedSessions: z.number().int().nonnegative(),
  /** Present only when the text would match another option's: "12 learners", then "· created first". */
  discriminator: z.string().optional(),
});
export type RecordingSourceOption = z.infer<typeof recordingSourceOptionSchema>;

/** "Batch that started 3 Oct 2026, 10:00 am · 4 sessions recorded", plus the discriminator when there is one. */
export function recordingSourceOptionLabel(
  option: RecordingSourceOption,
): string {
  const n = option.recordedSessions;
  const recorded =
    n === 0
      ? "no recordings yet"
      : `${n} session${n === 1 ? "" : "s"} recorded`;
  const text = `${option.label} · ${recorded}`;
  return option.discriminator ? `${text} · ${option.discriminator}` : text;
}

export const recordingSourceViewSchema = z.object({
  sourceId: z.string().nullable(),
  options: z.array(recordingSourceOptionSchema),
});
export type RecordingSourceView = z.infer<typeof recordingSourceViewSchema>;

export type RecordingSourceKind = "class" | "webinar";

export function recordingSourceUrl(
  kind: RecordingSourceKind,
  instanceId: string,
): string {
  const segment = kind === "class" ? "classes" : "webinars";
  return `/api/bookings/${segment}/${encodeURIComponent(instanceId)}/recording-source`;
}

/** What the picker sends for a select value. */
export function recordingSourceBody(value: string): RecordingSourceBody {
  return { sourceId: value === RECORDING_SOURCE_NONE ? null : value };
}
