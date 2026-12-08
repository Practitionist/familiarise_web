/** A platform incident on the database tier, declared and walked to completion through the real enumerator. */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { enumerateIncident } from "../../../lib/booking/platform-incidents";

/** Declares an incident inside the minute after `startsAt` and walks it to completion. */
export async function declareOver(startsAt: Date, userId: string) {
  const incident = await prisma.platformIncident.create({
    data: {
      startsAt: new Date(startsAt.getTime() + 60_000),
      endsAt: new Date(startsAt.getTime() + 2 * 60_000),
      reason: `db tier ${randomUUID()}`,
      declaredByUserId: userId,
    },
  });
  const failures: unknown[] = [];
  const complete = await enumerateIncident(
    incident,
    { limit: 10, pastDeadline: () => false, now: new Date() },
    {
      voided: 0,
      remediesCreated: 0,
      failed: (_id, error) => failures.push(error),
    },
  );
  expect(failures).toEqual([]);
  expect(complete).toBe(true);
  return incident.id;
}
