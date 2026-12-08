/**
 * The Run metrics card buckets runs by IST day on real Postgres. The day must
 * be the same whether `startedAt` is a plain timestamp (today) or a timestamptz
 * (after the schema cutover), and whatever the session's time zone.
 */
import { Prisma } from "@prisma/client";

import prisma from "../../../lib/prisma";
import { istDayOf } from "../../../lib/backoffice/job-run-metrics";

// 20:00 UTC on 7 December is 01:30 IST on 8 December.
const AS_PLAIN = Prisma.sql`'2026-12-07 20:00:00'::timestamp`;
const AS_TIMESTAMPTZ = Prisma.sql`'2026-12-07 20:00:00+00'::timestamptz`;
// 18:00 UTC is 23:30 IST, still 7 December.
const BEFORE_IST_MIDNIGHT = Prisma.sql`'2026-12-07 18:00:00'::timestamp`;

async function istDays(sessionZone: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${sessionZone}'`);
    const [row] = await tx.$queryRaw<
      { plain: string; tz: string; before: string }[]
    >(Prisma.sql`
      SELECT ${istDayOf(AS_PLAIN)} AS plain,
        ${istDayOf(AS_TIMESTAMPTZ)} AS tz,
        ${istDayOf(BEFORE_IST_MIDNIGHT)} AS before`);
    return row;
  });
}

describe("istDayOf", () => {
  it.each(["UTC", "America/New_York"])(
    "names the IST day for a plain and a timestamptz column on a %s session",
    async (zone) => {
      expect(await istDays(zone)).toEqual({
        plain: "2026-12-08",
        tz: "2026-12-08",
        before: "2026-12-07",
      });
    },
  );
});
