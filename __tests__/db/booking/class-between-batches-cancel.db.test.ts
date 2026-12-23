/**
 * A class that has held some of its sessions and still owes others can be
 * cancelled whole by its expert, its organisation and the back office: each
 * learner gets back what they were not delivered, the expert keeps the rest,
 * and the class no longer holds the expert in the organisation. An ₹8,000 seat
 * of eight ₹1,000 sessions. Real Postgres, the real routes and refund writer.
 */
import "./harness-guard-mocks";
import prisma from "../../../lib/prisma";
import { readHostedSessions } from "../../../lib/enterprise/hosted-sessions";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { HOUR_MS } from "./harness";
import { previewedCancel } from "./harness-cancel-quote";
import { hostCancels, staffCancels } from "./harness-class-series";
import { opsAdmin } from "./harness-edges";
import {
  CLASS,
  classSeat,
  realWriterEachTest,
  refundedPaise,
  UNDELIVERED,
  UNIT,
} from "./harness-guard-races";
import { sessionUser } from "./harness-session";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { NextRequest } from "next/server";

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

it("a class whose only session left is one the host cancelled refunds that session", async () => {
  const seat = await classSeat();
  const [missed, ...later] = seat.cls.occurrenceIds.slice(CLASS.delivered);
  const past = new Date(Date.now() - 5 * DAY_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: missed },
    data: {
      startsAt: past,
      endsAt: new Date(past.getTime() + HOUR_MS),
      completionStatus: "CANCELLED",
      hostCancelledAt: past,
    },
  });
  for (const [i, id] of later.entries()) {
    const startsAt = new Date(past.getTime() - (i + 10) * DAY_MS);
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        completionStatus: "COMPLETED",
      },
    });
  }

  expect((await hostCancels(seat.host, seat.cls.appointmentId)).status).toBe(
    200,
  );
  expect(await refundedPaise(seat.paymentId)).toBe(UNIT);
});

it("a class whose period is over still refuses the cancel: its completion settles what it never placed", async () => {
  const seat = await classBetweenBatches(-1);

  expect(await hostCancels(seat.host, seat.appointmentId)).toMatchObject({
    status: 409,
    body: { code: "SESSION_ALREADY_DELIVERED" },
  });
  expect(await hosted(seat)).toEqual([]);
  expect(await refundedPaise(seat.paymentId)).toBe(0);
});
