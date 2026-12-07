import { z } from "zod";

// Shared maintenance Redis keys (edge-safe).
export const REDIS_KEYS = {
  PHASE: "maintenance:phase",
  CONFIG: "maintenance:config",
  REVISION: "maintenance:revision",
  INTENT: "maintenance:intent",
} as const;

// One cache period bounds how long any instance enforces a phase the window no longer has.
export const MAINTENANCE_CACHE_MS = 15_000;

const revisionSchema = z.coerce.number().int().nonnegative();

/** Whether a transition recorded its intent and the mirror's published revision has not caught up; unparsable counts as behind. */
export function mirrorBehindIntent(
  revision: unknown,
  intent: unknown,
): boolean {
  const published = revisionSchema.safeParse(revision ?? 0);
  const intended = revisionSchema.safeParse(intent ?? 0);
  if (!published.success || !intended.success) return true;
  return intended.data > published.data;
}
