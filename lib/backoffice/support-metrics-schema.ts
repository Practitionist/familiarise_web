import { z } from "zod";

/** The periods Metrics offers: that many India days, ending today. */
export const METRICS_PERIOD_DAYS = [7, 30, 90] as const;
export type MetricsPeriodDays = (typeof METRICS_PERIOD_DAYS)[number];
export const DEFAULT_METRICS_PERIOD_DAYS: MetricsPeriodDays = 7;
const PERIOD_DAY_VALUES: readonly number[] = METRICS_PERIOD_DAYS;

/** The most cases or help flows one read takes; a busier period is reported as capped. */
export const METRICS_COHORT_CAP = 20_000;

const count = z.number().int().nonnegative();
const medianMs = z.number().nonnegative().nullable();

/** `days` as the Metrics URL and its API carry it; anything else is refused. */
export const metricsPeriodDaysSchema = z.coerce
  .number()
  .refine((value): value is MetricsPeriodDays =>
    PERIOD_DAY_VALUES.includes(value),
  );

/** `days` as the page's URL holds it; an unset or unknown value reads as the default. */
export function readMetricsPeriodDays(value: string | null): MetricsPeriodDays {
  const parsed = metricsPeriodDaysSchema.safeParse(value ?? undefined);
  return parsed.success ? parsed.data : DEFAULT_METRICS_PERIOD_DAYS;
}

const selfServeSchema = z.object({
  /** Help flows that ended without staff, of `flows` that ended either way. */
  solved: count,
  flows: count,
  passedToStaff: count,
  /** People who contacted support again within 7 days, of `people` a help flow settled. */
  cameBack: count,
  people: count,
});

const personRowSchema = z.object({
  /** Null for cases nobody is assigned to. */
  operator: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
    })
    .nullable(),
  resolved: count,
  replied: count,
  medianFirstReplyMs: medianMs,
});

/** Metrics: support figures for one period, each rate with its numerator and denominator. Client-safe. */
export const supportMetricsSchema = z.object({
  period: z.object({
    days: z.number(),
    /** The period is `[from, to)`: 00:00 IST on its first day to 00:00 IST after today. */
    from: z.string(),
    to: z.string(),
  }),
  /** Cases that reached staff in the period. */
  opened: count,
  /** Cases resolved in the period and still resolved. */
  resolved: count,
  firstReply: z.object({
    /** Replied to by their first-reply deadline, of `judged`. */
    met: count,
    judged: count,
    /** No reply yet and the deadline is still ahead; in neither `met` nor `judged`. */
    stillWithinTarget: count,
    /** No stored deadline, or closed before it without a staff reply; in neither. */
    notJudged: count,
    /** Opened by staff for a customer; in `opened`, and in none of the other first-reply figures. */
    staffOpened: count,
    replied: count,
    medianMs,
  }),
  resolution: z.object({
    /** Resolved by their resolution deadline, of `judged`. */
    met: count,
    judged: count,
    /** Resolved cases with no stored deadline. */
    notJudged: count,
    medianMs,
  }),
  reopened: z.object({
    /** Resolutions made in the period that were reopened within 7 days, of `resolutions`. */
    within7Days: count,
    resolutions: count,
  }),
  /** True when a read held more cases or help flows than it takes; the figures then cover the earliest ones. */
  capped: z.boolean(),
  /** Null for a viewer who may not read them. */
  selfServe: selfServeSchema.nullable(),
  byPerson: z.array(personRowSchema).nullable(),
});

export type SupportMetrics = z.infer<typeof supportMetricsSchema>;
export type SupportMetricsPersonRow = z.infer<typeof personRowSchema>;
export type SupportMetricsSelfServe = z.infer<typeof selfServeSchema>;
