/** A platform incident on the database tier, declared and walked to completion through the real enumerator. */
import { afterAll, expect } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { enumerateIncident } from "../../../lib/booking/platform-incidents";

const declared: string[] = [];

/**
 * Every incident a suite declares is removed after the suite: the tier shares one
 * database, and an undecided incident holds every later release over its window.
 */
export function trackIncident(id: string): string {
  declared.push(id);
  return id;
}

/** The suite's incidents and their remedies (a remedy restricts its incident's delete). */
async function removeDeclaredIncidents() {
  const ids = declared.splice(0);
  if (ids.length === 0) return;
  await prisma.incidentRemedy.deleteMany({
    where: { incidentId: { in: ids } },
  });
  await prisma.platformIncident.deleteMany({ where: { id: { in: ids } } });
}

afterAll(removeDeclaredIncidents);

/** Declares an incident inside the minute after `startsAt`, not walked yet. */
export async function incidentOver(startsAt: Date, userId: string) {
  const incident = await prisma.platformIncident.create({
    data: {
      startsAt: new Date(startsAt.getTime() + 60_000),
      endsAt: new Date(startsAt.getTime() + 2 * 60_000),
      reason: `db tier ${randomUUID()}`,
      declaredByUserId: userId,
    },
  });
  trackIncident(incident.id);
  return incident;
}

/** Declares an incident inside the minute after `startsAt` and walks it to completion. */
export async function declareOver(startsAt: Date, userId: string) {
  const incident = await incidentOver(startsAt, userId);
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
