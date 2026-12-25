import { z } from "zod";

/** Every Library tab; each role shows a subset in its own order. */
export const LibraryTabSchema = z.enum([
  "purchases",
  "recordings",
  "documents",
]);

export type LibraryTab = z.infer<typeof LibraryTabSchema>;

/** The requested `?tab=` when this viewer has that tab, else their first one. */
export function resolveLibraryTab<T extends LibraryTab>(
  raw: string | string[] | undefined,
  available: readonly [T, ...T[]],
): T {
  const parsed = LibraryTabSchema.safeParse(raw);
  return (
    available.find((tab) => parsed.success && tab === parsed.data) ??
    available[0]
  );
}

/**
 * Where My purchases sends a `?tab=` for attended sessions: that tab of the
 * learner Library, filters kept. Null keeps the viewer on purchases.
 */
export function attendedTabRedirect(
  searchParams: Record<string, string | string[] | undefined>,
  learnerId: string | null,
): string | null {
  const tab = LibraryTabSchema.safeParse(searchParams.tab);
  if (!learnerId || !tab.success || tab.data === "purchases") return null;
  const query = new URLSearchParams({ tab: tab.data });
  for (const [key, value] of Object.entries(searchParams)) {
    if (key !== "tab" && typeof value === "string") query.set(key, value);
  }
  return `/dashboard/learner/${learnerId}/library?${query}`;
}
