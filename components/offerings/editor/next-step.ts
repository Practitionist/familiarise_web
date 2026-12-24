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
  expertId: string;
  saved: unknown;
  /** Set when an organisation saved it: it has its own page for the times. */
  organizationId?: string;
}): string | null {
  if (args.type !== "class") return null;
  const saved = SavedClassSchema.safeParse(args.saved);
  if (!saved.success) return null;
  const { id, appointment } = saved.data;
  if (appointment?.occurrences.some((row) => !row.deletedAt)) return null;
  if (args.organizationId) {
    return `/dashboard/organization/${encodeURIComponent(args.organizationId)}/catalog/class/${id}/timings?from=editor`;
  }
  return `/dashboard/expert/${encodeURIComponent(args.expertId)}/appointments/unscheduled-class-${id}/timings?from=editor`;
}
