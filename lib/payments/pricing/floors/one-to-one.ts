import type { PlanScreenShare } from "@prisma/client";

/** Session lengths: the first bucket whose `maxMinutes` covers the session applies. */
export const SESSION_BUCKETS = [
  { maxMinutes: 30, minPaise: 49_900, defaultPaise: 79_900 },
  { maxMinutes: 45, minPaise: 79_900, defaultPaise: 119_900 },
  { maxMinutes: 60, minPaise: 99_900, defaultPaise: 149_900 },
] as const;

/** Past 60 minutes both prices grow by the minute at these hourly rates. */
export const LONG_SESSION_HOURLY = {
  minPaise: 99_900,
  defaultPaise: 149_900,
} as const;

/** Added to a session's minimum for each hour of a sharper shared screen. */
export const SCREEN_SHARE_ADDITION_PER_HOUR_PAISE = {
  NONE: 0,
  P720: 0,
  P1080: 20_000,
  P1440: 80_000,
} as const satisfies Record<PlanScreenShare, number>;

/** A session in a pack, mentorship or monthly plan may cost at most this far below a single one. */
export const MAX_PACK_DISCOUNT_BPS = 2_000; // Softer: 2_500.
