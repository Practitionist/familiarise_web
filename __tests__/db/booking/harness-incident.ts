/** A platform incident on the database tier, declared and walked to completion through the real enumerator. */
import { afterAll, expect } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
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

const WINDOW_MS = 3 * 60_000;

/** The first three minutes of the day `daysAgo` back that no seeded session touches, so an incident inside them reaches only the session placed there. */
export async function freeShortWindow(daysAgo: number) {
  const day = new Date(Date.now() - daysAgo * 24 * HOUR_MS);
  let start = day.setUTCHours(0, 0, 0, 0);
  const sessions = await prisma.appointmentOccurrence.findMany({
    where: {
      endsAt: { gt: day },
      startsAt: { lt: new Date(start + 24 * HOUR_MS) },
    },
    orderBy: { startsAt: "asc" },
    select: { startsAt: true, endsAt: true },
  });
  for (const taken of sessions) {
    if (taken.startsAt.getTime() >= start + WINDOW_MS) break;
    start = Math.max(start, taken.endsAt.getTime());
  }
  return { startsAt: new Date(start), endsAt: new Date(start + WINDOW_MS) };
}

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
  const failures: { id: string; error: unknown }[] = [];
  const complete = await enumerateIncident(
    incident,
    { limit: 10, pastDeadline: () => false, now: new Date() },
    {
      voided: 0,
      remediesCreated: 0,
      failed: (id, error) => failures.push({ id, error }),
    },
  );
  // Another suite's session can lie at the same minute; its failure is not this host's.
  const host = await prisma.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  const others = host
    ? await prisma.appointmentOccurrence.findMany({
        where: {
          id: { in: failures.map(({ id }) => id) },
          expertProfileId: { not: host.id },
        },
        select: { id: true },
      })
    : [];
  const isOthers = new Set(others.map(({ id }) => id));
  expect(failures.filter(({ id }) => !isOthers.has(id))).toEqual([]);
  expect(complete).toBe(true);
  return incident.id;
}
