import type { PlanScreenShare } from "@prisma/client";

type FloorByScreenShare = Record<PlanScreenShare, number>;
type GroupFloorSet = {
  /** One webinar seat, up to 60 minutes. */
  webinarSeat: FloorByScreenShare;
  /** One class seat for one lesson, up to 60 minutes. */
  classLesson: FloorByScreenShare;
};

/** The price levels the owner compared; only the active one is enforced. */
export const GROUP_FLOOR_SETS = {
  middle: {
    webinarSeat: { NONE: 24_900, P720: 34_900, P1080: 54_900, P1440: 94_900 },
    classLesson: { NONE: 25_000, P720: 35_000, P1080: 55_000, P1440: 95_000 },
  },
  strong: {
    webinarSeat: { NONE: 34_900, P720: 49_900, P1080: 79_900, P1440: 144_900 },
    classLesson: { NONE: 37_500, P720: 50_000, P1080: 85_000, P1440: 145_000 },
  },
  premium: {
    webinarSeat: { NONE: 49_900, P720: 69_900, P1080: 99_900, P1440: 179_900 },
    classLesson: { NONE: 50_000, P720: 70_000, P1080: 110_000, P1440: 180_000 },
  },
} as const satisfies Record<string, GroupFloorSet>;

/** The level every webinar and class is held to: change this one word to move all of them. */
export const ACTIVE_GROUP_FLOORS: GroupFloorSet = GROUP_FLOOR_SETS.strong;

/** Paid seats that cover the running costs at the active minimum, shown to the host as advice. */
export const SEATS_THAT_COVER_COSTS = {
  WEBINAR: { NONE: 3, P720: 2, P1080: 2, P1440: 2 },
  CLASS: { NONE: 2, P720: 2, P1080: 2, P1440: 2 },
} as const satisfies Record<"WEBINAR" | "CLASS", FloorByScreenShare>;
