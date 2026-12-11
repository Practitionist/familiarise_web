import { z } from "zod";

const blankToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const text = z.preprocess(
  blankToUndefined,
  z.string().trim().max(200).optional(),
);

const isoDate = z.string().date();
const isoInstant = z.string().datetime({ offset: true });

/** A `since` or `until` that names a whole India day rather than an instant. */
export function isDateOnly(value: string): boolean {
  return isoDate.safeParse(value).success;
}

/** An ISO instant, or a `YYYY-MM-DD` India day; partial dates fail. */
const instant = z.preprocess(
  blankToUndefined,
  z
    .string()
    .trim()
    .max(64)
    .refine(
      (value) =>
        isoDate.safeParse(value).success || isoInstant.safeParse(value).success,
      "Use YYYY-MM-DD or an ISO time",
    )
    .optional(),
);

/** One-click filter sets: `staff-refunds` is every refund action taken by a staff member. */
const OPS_LOG_PRESETS = ["staff-refunds"] as const;
export type OpsLogPreset = (typeof OPS_LOG_PRESETS)[number];

/** The audit log's filters, from its URL or the API query. */
export const OpsLogFiltersSchema = z.object({
  actorUserId: text,
  surface: text,
  targetKind: text,
  targetId: text,
  action: text,
  /** A day starts at 00:00 IST; an instant is taken as given. */
  since: instant,
  /** A day runs to its end in IST; an instant is included. */
  until: instant,
  preset: z.preprocess(blankToUndefined, z.enum(OPS_LOG_PRESETS).optional()),
});

export type OpsLogFilters = z.infer<typeof OpsLogFiltersSchema>;

export const OPS_LOG_FILTER_KEYS = OpsLogFiltersSchema.keyof().options;

/**
 * Filters from a page URL, read one key at a time: a bad value drops that
 * filter rather than the page.
 */
export function opsLogFiltersFrom(
  get: (key: keyof OpsLogFilters) => string | null | undefined,
): OpsLogFilters {
  const valid: Record<string, string> = {};
  for (const key of OPS_LOG_FILTER_KEYS) {
    const value = get(key)?.trim();
    if (value && OpsLogFiltersSchema.shape[key].safeParse(value).success) {
      valid[key] = value;
    }
  }
  return OpsLogFiltersSchema.parse(valid);
}

/** Filters from a server page's `searchParams`. */
export function opsLogFiltersFromSearchParams(
  searchParams: Record<string, string | string[] | undefined>,
): OpsLogFilters {
  return opsLogFiltersFrom((key) => {
    const raw = searchParams[key];
    return Array.isArray(raw) ? raw[0] : raw;
  });
}
