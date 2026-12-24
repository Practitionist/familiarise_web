/**
 * Keyset continuation over `(timestamp, id)`: rows created in one millisecond
 * continue by id, in exactly the order ORDER BY gave them, in both directions.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";

import prisma from "../../lib/prisma";
import { readConsultantAppointmentsPage } from "../../lib/data/consultant-appointments";
import { readRequestsInbox } from "../../lib/data/requests-inbox";
import { encodeInboxCursor } from "../../lib/dashboard/requests-inbox-state";
import { HOUR_MS, seedConsultee, seedHost } from "./booking/harness";

const SHARED = "2025-01-06T10:00:00.000Z";
/** Exact keys, oldest first: a, c and e share one millisecond and order by id, whose first digit they are. */
const STAMPS = [
  { prefix: "4", at: "2025-01-06T09:59:59.999Z" },
  { prefix: "a", at: SHARED },
  { prefix: "c", at: SHARED },
  { prefix: "e", at: SHARED },
  { prefix: "b", at: "2025-01-06T10:00:00.001Z" },
];

async function stamp(
  table: "Appointment" | "Consultation",
  id: string,
  at: string,
) {
  const column = table === "Appointment" ? "createdAt" : "requestedAt";
  await prisma.$executeRawUnsafe(
    `UPDATE "${table}" SET "${column}" = $1::timestamptz WHERE id = $2`,
    at,
    id,
  );
}

async function seedRequests() {
  const host = await seedHost();
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Keyset consultation",
      pricePaise: BigInt(100_000),
      expertProfileId: host.expertProfileId,
    },
  });
  const suffix = randomUUID();
  const ids: string[] = [];
  for (const { prefix, at } of STAMPS) {
    const consultee = await seedConsultee();
    const id = `${prefix}${suffix.slice(1)}`;
    await prisma.consultation.create({
      data: {
        id,
        consultationPlanId: plan.id,
        requestedById: consultee.learnerProfileId,
        status: "REJECTED",
        bookingSource: "REQUEST_SUBMITTED",
      },
    });
    await stamp("Consultation", id, at);
    ids.push(id);
  }
  return { host, plan, ids };
}

describe("consultant appointments: Load older continues inside a shared millisecond", () => {
  it("returns every older row after a cursor inside a shared millisecond", async () => {
    const { host, ids: consultationIds } = await seedRequests();
    const suffix = randomUUID();
    const appointmentIds: string[] = [];
    for (const [i, { prefix, at }] of STAMPS.entries()) {
      const id = `${prefix}${suffix.slice(1)}`;
      await prisma.appointment.create({
        data: {
          id,
          appointmentType: "CONSULTATION",
          consultationId: consultationIds[i],
        },
      });
      // Every session has ended, so each row is a past row.
      const startsAt = new Date(Date.UTC(2025, 0, 1, i * 2));
      await prisma.appointmentOccurrence.create({
        data: {
          appointmentId: id,
          ordinal: 1,
          startsAt,
          endsAt: new Date(startsAt.getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId: host.expertProfileId,
          completionStatus: "COMPLETED",
        },
      });
      await stamp("Appointment", id, at);
      appointmentIds.push(id);
    }
    const [m, a, q] = appointmentIds;
    const cursorRow = await prisma.appointment.findUniqueOrThrow({
      where: { id: q },
      select: { id: true, createdAt: true },
    });

    const page = await readConsultantAppointmentsPage({
      expertProfileId: host.expertProfileId,
      scope: { kind: "personal" },
      window: "older",
      before: cursorRow,
    });

    // Newest first: z → q (the cursor) → a → m (the previous millisecond).
    expect(page.rows.map((r) => r.id).sort()).toEqual([a, m].sort());
  });
});

describe("requests inbox: one source pages inside a shared millisecond", () => {
  async function walk(cp: string, sort: "old" | "new"): Promise<string[]> {
    const seen: string[] = [];
    let after: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const page = await readRequestsInbox({
        expertProfileId: cp,
        type: "consultation",
        chip: "declined",
        sort,
        page: 1,
        after,
        limit: 1,
      });
      expect(page.meta.paging).toBe("cursor");
      seen.push(...page.rows.map((r) => r.id));
      after = page.meta.nextCursor;
      if (!after) break;
    }
    return seen;
  }

  it("walks oldest first in exact key order, one row a page", async () => {
    const { host, ids } = await seedRequests();
    expect(await walk(host.expertProfileId, "old")).toEqual(ids);
  });

  it("walks newest first in exact key order, one row a page", async () => {
    const { host, ids } = await seedRequests();
    expect(await walk(host.expertProfileId, "new")).toEqual([...ids].reverse());
  });

  it("continues past a cursor whose millisecond holds rows on both sides", async () => {
    const { host, ids } = await seedRequests();
    const [, a, q, z, b] = ids;
    const cursorRow = await prisma.consultation.findUniqueOrThrow({
      where: { id: q },
      select: { id: true, requestedAt: true },
    });
    const page = await readRequestsInbox({
      expertProfileId: host.expertProfileId,
      type: "consultation",
      chip: "declined",
      sort: "old",
      page: 1,
      after: encodeInboxCursor(cursorRow),
      limit: 10,
    });
    expect(page.rows.map((r) => r.id)).toEqual([z, b]);
    expect(page.rows.map((r) => r.id)).not.toContain(a);
  });

  it("a time sort over several sources pages a window, never a cursor", async () => {
    const { host } = await seedRequests();
    const page = await readRequestsInbox({
      expertProfileId: host.expertProfileId,
      type: "consultation",
      sort: "new",
      page: 1,
      after: null,
    });
    expect(page.meta.paging).toBe("ranked");
    expect(page.meta.nextCursor).toBeNull();
  });
});
