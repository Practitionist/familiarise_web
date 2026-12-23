/**
 * Where a saved offering leads next. A class is created without a calendar, so
 * one with no session goes on to Manage timings, where setting them can wait.
 */
import { z } from "zod";

const SavedClassSchema = z.object({
  id: z.string(),
  appointment: z
    .object({
      occurrences: z.array(z.object({ deletedAt: z.unknown().optional() })),
    })
    .nullish(),
});

/** The timings page of a class with no session, opened as the editor's second step. */
export function nextStepAfterSave(args: {
  type: string;
  consultantId: string;
  saved: unknown;
  /** An organisation's save returns to its catalog; it has no timings page. */
  organizationId?: string;
}): string | null {
  if (args.type !== "class" || args.organizationId) return null;
  const saved = SavedClassSchema.safeParse(args.saved);
  if (!saved.success) return null;
  const { id, appointment } = saved.data;
  if (appointment?.occurrences.some((row) => !row.deletedAt)) return null;
  return `/dashboard/consultant/${encodeURIComponent(args.consultantId)}/appointments/unscheduled-class-${id}/timings?from=editor`;
}
