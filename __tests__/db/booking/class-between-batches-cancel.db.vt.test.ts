/**
 * A class that has held some of its sessions and still owes others can be
 * cancelled whole by its expert, its organisation and the back office: each
 * learner gets back what they were not delivered, the expert keeps the rest,
 * and the class no longer holds the expert in the organisation. An ₹8,000 seat
 * of eight ₹1,000 sessions. Real Postgres, the real routes and refund writer.
 */
import { describe, expect, it } from "vitest";
import "./harness-guard-mocks.vt";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { readHostedSessions } from "../../../lib/enterprise/hosted-sessions";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { HOUR_MS } from "./harness";
import { previewedCancel } from "./harness-cancel-quote";
import { hostCancels, staffCancels } from "./harness-class-series.vt";
import { opsAdmin } from "./harness-edges.vt";
import {
  CLASS,
  classSeat,
  realWriterEachTest,
  refundedPaise,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races.vt";
import { sessionUser } from "./harness-session.vt";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";

realWriterEachTest();

const DAY_MS = 24 * HOUR_MS;

/** The seat on the organisation's class: two sessions held, and no time for the other six while its period runs. */
async function classBetweenBatches(periodDays = 20) {
  const seat = await classSeat();
  const org = await seedOrgWithExpert(seat.host);
  await prisma.class.update({
    where: { id: seat.cls.classId },
    data: {
      schedulingPeriodStartsAt: new Date(Date.now() - 40 * DAY_MS),
      schedulingPeriodEndsAt: new Date(Date.now() + periodDays * DAY_MS),
      classPlan: { update: { organizationId: org.orgId } },
    },
  });
  await prisma.appointmentOccurrence.deleteMany({
    where: { id: { in: seat.cls.occurrenceIds.slice(CLASS.delivered) } },
  });
  return { ...seat, org, appointmentId: seat.cls.appointmentId };
}
type Seated = Awaited<ReturnType<typeof classBetweenBatches>>;

const hosted = async ({ org }: Seated) =>
  (
    await readHostedSessions(
      prisma,
      {
        organizationId: org.orgId,
        expertProfileId: org.host.expertProfileId,
      },
      new Date(),
    )
  ).map((s) => s.appointmentId);

async function organisationCancels({ org, appointmentId }: Seated) {
  sessionUser.current = {
    id: org.ownerUserId,
    role: "USER",
    expertProfileId: null,
    learnerProfileId: null,
    name: "Owner",
  };
  sessionUser.privileged = false;
  const quoted = await previewedCancel(appointmentId);
  const res = await cancelRoute(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ reason: "EXPERT_UNAVAILABLE" }),
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );
  return { quoted, status: res.status, body: await res.json() };
}

const DOORS: Record<string, (seat: Seated) => Promise<{ status: number }>> = {
  "its expert": (seat) => hostCancels(seat.host, seat.appointmentId),
  "its organisation": organisationCancels,
  "the back office": (seat) => staffCancels(opsAdmin.id, seat.appointmentId),
};

describe("a class with sessions held and sessions still to place", () => {
  it.each(Object.keys(DOORS))(
    "cancelled by %s refunds the sessions not held and leaves the expert the rest",
    async (door) => {
      const seat = await classBetweenBatches();
      expect(await hosted(seat)).toEqual([seat.appointmentId]);

      expect((await DOORS[door](seat)).status).toBe(200);

      const earning = await prisma.expertEarnings.findFirstOrThrow({
        where: { paymentId: seat.paymentId },
        select: { expertSharePaise: true, refundedSharePaise: true },
      });
      const cls = await prisma.class.findUniqueOrThrow({
        where: { id: seat.cls.classId },
        select: { status: true },
      });
      expect({
        cls: cls.status,
        refunded: await refundedPaise(seat.paymentId),
        // The expert's 80% of the two sessions held.
        kept:
          Number(earning.expertSharePaise) - Number(earning.refundedSharePaise),
        hosted: await hosted(seat),
      }).toEqual({
        cls: "CANCELLED",
        refunded: UNDELIVERED,
        kept: 0.8 * CLASS.delivered * UNIT,
        hosted: [],
      });
    },
  );

  it("is quoted to the organisation at what the cancel then refunds", async () => {
    const seat = await classBetweenBatches();
    expect((await organisationCancels(seat)).quoted).toMatchObject({
      wholeEvent: true,
      estimatedRefundPaise: UNDELIVERED,
    });
  });
});

/** Every session of the class held, but for `missed`, which the host cancelled; those in `madeUp` were then held at a later time. */
async function classWithMisses(missed: number[], madeUp: number[]) {
  const seat = await classBetweenBatches(-1);
  const at = (daysAgo: number) => {
    const startsAt = new Date(Date.now() - daysAgo * DAY_MS);
    return { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) };
  };
  const { appointmentId } = seat;
  const row = { appointmentId, expertProfileId: seat.host.expertProfileId };
  await prisma.appointmentOccurrence.deleteMany({ where: { appointmentId } });
  for (let ordinal = 1; ordinal <= CLASS.sessions; ordinal += 1) {
    const time = at(20 - ordinal);
    await prisma.appointmentOccurrence.create({
      data: missed.includes(ordinal)
        ? {
            ...row,
            ...time,
            ordinal,
            completionStatus: "CANCELLED",
            hostCancelledAt: time.startsAt,
          }
        : { ...row, ...time, ordinal, completionStatus: "COMPLETED" },
    });
  }
  for (const ordinal of madeUp) {
    await prisma.appointmentOccurrence.create({
      data: {
        ...row,
        ...at(10 - ordinal),
        ordinal,
        completionStatus: "COMPLETED",
      },
    });
  }
  return seat;
}

const DELIVERED = {
  status: 409,
  body: { code: "SESSION_ALREADY_DELIVERED" },
};

it("a class whose missed session was made up is delivered: the cancel is refused and it holds nobody", async () => {
  const seat = await classWithMisses([3], [3]);

  expect(await hosted(seat)).toEqual([]);
  expect(await hostCancels(seat.host, seat.appointmentId)).toMatchObject(
    DELIVERED,
  );
});

it("a class with one miss made up and another open owes the open one only", async () => {
  const seat = await classWithMisses([3, 4], [3]);

  expect(await hosted(seat)).toEqual([seat.appointmentId]);
  expect((await hostCancels(seat.host, seat.appointmentId)).status).toBe(200);
  expect(await refundedPaise(seat.paymentId)).toBe(UNIT);
});

it("a class is not cancelled while a session's room is still on, the host's extension included", async () => {
  const seat = await classBetweenBatches();
  const endsAt = new Date(Date.now() - 5 * 60_000);
  const last = seat.cls.occurrenceIds[CLASS.delivered - 1];
  await prisma.appointmentOccurrence.update({
    where: { id: last },
    data: {
      startsAt: new Date(endsAt.getTime() - HOUR_MS),
      endsAt,
      completionStatus: "SCHEDULED",
    },
  });
  const extended = await prisma.meeting.create({
    data: {
      streamCallId: `occurrence-${last}`,
      appointmentOccurrenceId: last,
      extendedSeconds: 900,
      extensionsUsed: 1,
    },
  });

  expect(await hostCancels(seat.host, seat.appointmentId)).toMatchObject({
    status: 409,
    body: { code: "SESSION_IN_PROGRESS" },
  });

  await prisma.meeting.update({
    where: { id: extended.id },
    data: { extendedSeconds: 0 },
  });
  expect((await hostCancels(seat.host, seat.appointmentId)).status).toBe(200);
});

it("a seat paid with credits that had a session is quoted as decided by support, not as refunded", async () => {
  const seat = await classBetweenBatches();
  await prisma.$transaction([
    prisma.paymentLeg.deleteMany({ where: { paymentId: seat.paymentId } }),
    prisma.payment.update({
      where: { id: seat.paymentId },
      data: { amountPaise: BigInt(0), paymentIntent: `free_${randomUUID()}` },
    }),
  ]);
  sessionUser.current = {
    id: seat.host.userId,
    role: "CONSULTANT",
    expertProfileId: seat.host.expertProfileId,
    learnerProfileId: null,
  };
  sessionUser.privileged = false;

  expect(await previewedCancel(seat.appointmentId)).toMatchObject({
    attendeeCount: 0,
    supportSeatCount: 1,
    estimatedRefundPaise: 0,
  });
});

it("a class whose period is over still refuses the cancel: its completion settles what it never placed", async () => {
  const seat = await classBetweenBatches(-1);

  expect(await hostCancels(seat.host, seat.appointmentId)).toMatchObject(
    DELIVERED,
  );
  expect(await hosted(seat)).toEqual([]);
  expect(await refundedPaise(seat.paymentId)).toBe(0);
});
