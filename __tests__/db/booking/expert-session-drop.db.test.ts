/**
 * "I can't make this session" through the drop route on real Postgres: a drop
 * frees the time, moves the plan's end 7 days and tells both sides once; inside
 * 24 hours, on the clock reading the release lands on, or from the plan's third
 * drop on, it records a strike. A drop while a reschedule or a payment dispute
 * is open or on a plan no longer active is refused.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route";

vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
// The staged row is what is pinned, not the rendered email.
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
// Both racers reach their transactions, so Postgres alone arbitrates the count.
vi.mock("../../../utils/appointmentlock", async () => ({
  ...(await vi.importActual<typeof import("../../../utils/appointmentlock")>(
    "../../../utils/appointmentlock",
  )),
  withAppointmentLock: (_id: string, fn: (lock: unknown) => unknown) => fn({}),
}));
// The transaction's first clock read, which a test may set; the release's own reading stays the database's.
vi.mock("../../../lib/booking/session-return", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/session-return")
  >("../../../lib/booking/session-return");
  return { ...actual, dbNow: vi.fn(actual.dbNow) };
});

import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { POST as dropRoute } from "../../../app/api/appointments/[appointmentId]/occurrences/[occurrenceId]/drop/route";
import { dropRequest } from "../../../lib/booking/plan-session-request";
import { DROP_STRIKE_COPY } from "../../../lib/booking/session-drop-rules";
import {
  dbNow,
  readPlanSession,
  releaseToPlan,
} from "../../../lib/booking/session-return";
import {
  countExpertStrikes,
  recordExpertStrike,
} from "../../../lib/booking/expert-reliability";
import { HOUR_MS, seedLearner, seedOneToOne } from "./harness";
import { incidentOver } from "./harness-incident";
import { sessionUser } from "./harness-session";
import {
  planAfter,
  seedLivePlan,
  toldBothOnce,
  type LivePlan,
} from "./harness-plan-sessions";

/** A whole hour `hours` from now, so every start sits on the half-hour grid. */
const hoursAhead = (hours: number) =>
  new Date(Math.ceil((Date.now() + hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

/** The expert's button press on one session, through the route. */
async function drop(
  plan: LivePlan,
  occurrenceId: string,
  acceptsStrike = false,
) {
  sessionUser.current = {
    id: plan.host.userId,
    expertProfileId: plan.host.expertProfileId,
  };
  const { url, init } = dropRequest(
    plan.appointmentId,
    occurrenceId,
    acceptsStrike,
  );
  const res = await dropRoute(
    new NextRequest(`http://localhost${url}`, init as never),
    {
      params: Promise.resolve({
        appointmentId: plan.appointmentId,
        occurrenceId,
      }),
    },
  );
  return { status: res.status, body: await res.json() };
}

it.each([
  { notice: 30, strikes: [], listed: "[]" },
  {
    notice: 10,
    strikes: ["EXPERT_SHORT_NOTICE_DROP"],
    listed: '["EXPERT_SHORT_NOTICE_DROP"]',
  },
])(
  "a drop with $notice hours' notice frees the time, extends the plan 7 days, tells both sides and records the strikes $listed",
  async ({ notice, strikes }) => {
    const plan = await seedLivePlan([
      hoursAhead(notice),
      hoursAhead(notice + 168),
    ]);
    const [first] = plan.occurrenceIds;

    const res = await drop(plan, first, strikes.length > 0);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      sessionsDropped: 1,
      strike: strikes.length > 0,
    });
    expect(await planAfter(plan)).toEqual({
      extendedDays: 7,
      dropped: 1,
      strikes,
      ...toldBothOnce(plan, "PLAN_SESSION_DROPPED"),
    });
    const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: first },
      select: { completionStatus: true, startsAt: true, endsAt: true },
    });
    expect(session.completionStatus).toBe("CANCELLED");
    // The expert's time is free: another learner's confirmed booking takes it.
    await expect(
      seedOneToOne(
        "consultation",
        plan.host,
        await seedLearner(),
        { startsAt: session.startsAt, endsAt: session.endsAt },
        { status: "APPROVED", isTentative: false },
      ),
    ).resolves.toMatchObject({ occurrenceId: expect.any(String) });
  },
);

it("refuses a drop inside 24 hours whose confirm named no strike, and moves nothing", async () => {
  const plan = await seedLivePlan([hoursAhead(10)]);

  const res = await drop(plan, plan.occurrenceIds[0], false);

  expect(res).toMatchObject({
    status: 409,
    body: { code: "SESSION_DROP_STRIKE_UNCONFIRMED" },
  });
  expect(await planAfter(plan)).toMatchObject({
    extendedDays: 0,
    dropped: 0,
    strikes: [],
  });
});

it("allows a third drop with 60 hours' notice, only with its strike named, and still moves the plan end 7 days", async () => {
  const plan = await seedLivePlan([30, 60, 90, 120].map(hoursAhead));
  const [a, b, c, d] = plan.occurrenceIds;
  expect(await drop(plan, a)).toMatchObject({
    status: 200,
    body: { strike: false },
  });
  expect(await drop(plan, b)).toMatchObject({
    status: 200,
    body: { strike: false },
  });
  expect(await planAfter(plan)).toMatchObject({
    extendedDays: 14,
    dropped: 2,
    strikes: [],
  });

  expect(await drop(plan, c)).toEqual({
    status: 409,
    body: expect.objectContaining({
      code: "SESSION_DROP_STRIKE_UNCONFIRMED",
      error: DROP_STRIKE_COPY.PAST_FREE,
    }),
  });
  expect(await planAfter(plan)).toMatchObject({ extendedDays: 14, dropped: 2 });

  expect(await drop(plan, c, true)).toMatchObject({
    status: 200,
    body: { sessionsDropped: 3, strike: true },
  });
  expect(await drop(plan, d, true)).toMatchObject({
    status: 200,
    body: { sessionsDropped: 4, strike: true },
  });
  expect(await planAfter(plan)).toMatchObject({
    extendedDays: 28,
    dropped: 4,
    strikes: ["EXPERT_REPEAT_DROP", "EXPERT_REPEAT_DROP"],
  });
});

it("refuses a drop while a reschedule is open", async () => {
  const open = await seedLivePlan([hoursAhead(30)]);
  await prisma.rescheduleRequest.create({
    data: {
      appointmentId: open.appointmentId,
      openForAppointmentId: open.appointmentId,
      initiatorRole: "LEARNER",
      initiatedById: open.learner.userId,
      releasedOccurrenceIds: [],
      expiresAt: hoursAhead(48),
    },
  });
  expect(await drop(open, open.occurrenceIds[0])).toMatchObject({
    status: 409,
    body: { code: "SESSION_DROP_RESCHEDULE_OPEN" },
  });
  expect(await planAfter(open)).toMatchObject({ extendedDays: 0, dropped: 0 });
});

it.each([
  [
    "while a payment dispute is open",
    "DISPUTE_ACTIVE",
    (plan: LivePlan) =>
      prisma.dispute.create({
        data: {
          paymentId: plan.paymentId,
          amountPaise: BigInt(600_000),
          reason: "fraudulent",
          status: "NEEDS_RESPONSE",
          disputeId: `disp_dbtier_${randomUUID()}`,
          paymentGateway: "RAZORPAY",
        },
      }),
  ],
  [
    "on a plan that is no longer active",
    "SESSION_NOT_DROPPABLE",
    (plan: LivePlan) =>
      prisma.mentorship.update({
        where: { id: plan.mentorshipId },
        data: { status: "CANCELLED", cancelledAt: new Date() },
      }),
  ],
] as const)(
  "refuses a drop %s and moves nothing",
  async (_label, code, settle) => {
    const plan = await seedLivePlan([hoursAhead(30)]);
    await settle(plan);

    const res = await drop(plan, plan.occurrenceIds[0]);

    expect(res).toMatchObject({ status: 409, body: { code } });
    expect(await planAfter(plan)).toEqual({
      extendedDays: 0,
      dropped: 0,
      strikes: [],
      bellRecipients: [],
      emails: [],
    });
    expect(
      await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: plan.occurrenceIds[0] },
        select: { completionStatus: true },
      }),
    ).toEqual({ completionStatus: "SCHEDULED" });
  },
);

it("judges the second of two concurrent drops on the first one's count, so only one of them is free", async () => {
  const plan = await seedLivePlan([30, 60].map(hoursAhead));
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { sessionsDroppedByExpert: 1 },
  });

  const answers = await Promise.all(
    plan.occurrenceIds.map((id) => drop(plan, id)),
  );

  expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
  expect(answers.find((a) => a.status === 409)?.body.code).toBe(
    "SESSION_DROP_STRIKE_UNCONFIRMED",
  );
  expect(await planAfter(plan)).toMatchObject({
    extendedDays: 7,
    dropped: 2,
    strikes: [],
  });
});

it("re-checks the start on the database clock as the release lands, not on a time read earlier", async () => {
  const startedAt = new Date(
    Math.floor((Date.now() - HOUR_MS) / HOUR_MS) * HOUR_MS,
  );
  const plan = await seedLivePlan([startedAt, hoursAhead(30)]);
  // A clock read before the session started, as a long transaction would hold it.
  const stale = new Date(startedAt.getTime() - 60_000);
  const releaseAt = (occurrenceId: string) =>
    prisma
      .$transaction(async (tx) => {
        const occ = await readPlanSession(tx, plan.appointmentId, occurrenceId);
        const result = await releaseToPlan(tx, occ, {
          now: stale,
          leadMs: 0,
          strictlyAfter: true,
          reason: "DROPPED_BY_EXPERT",
          actorUserId: plan.host.userId,
        });
        throw Object.assign(new Error("roll back"), { result });
      })
      .catch((error: { result?: { kind: string } }) => error.result?.kind);

  expect(await releaseAt(plan.occurrenceIds[0])).toBe("late");
  expect(await releaseAt(plan.occurrenceIds[1])).toBe("released");
});

describe("a drop whose first clock read is just outside 24 hours and whose release lands inside them", () => {
  /** A session starting at 10:00 tomorrow, first read at 09:59:59.9 today: the release itself lands after 10:00 today. */
  async function seedAtTheMark() {
    const plan = await seedLivePlan([hoursAhead(10), hoursAhead(178)]);
    const [first] = plan.occurrenceIds;
    const { startsAt } = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: first },
      select: { startsAt: true },
    });
    vi.mocked(dbNow, { deep: true }).mockResolvedValueOnce(
      new Date(startsAt.getTime() - 24 * HOUR_MS - 100),
    );
    return { plan, first };
  }

  it("rolls back with the unconfirmed-strike refusal when the confirm named no strike", async () => {
    const { plan, first } = await seedAtTheMark();

    const res = await drop(plan, first, false);

    expect(res).toMatchObject({
      status: 409,
      body: { code: "SESSION_DROP_STRIKE_UNCONFIRMED" },
    });
    expect(await planAfter(plan)).toMatchObject({
      extendedDays: 0,
      dropped: 0,
      strikes: [],
    });
    expect(
      await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: first },
        select: { completionStatus: true },
      }),
    ).toEqual({ completionStatus: "SCHEDULED" });
  });

  it("records the strike when the confirm named it", async () => {
    const { plan, first } = await seedAtTheMark();

    const res = await drop(plan, first, true);

    expect(res).toMatchObject({ status: 200, body: { strike: true } });
    expect(await planAfter(plan)).toMatchObject({
      extendedDays: 7,
      dropped: 1,
      strikes: ["EXPERT_SHORT_NOTICE_DROP"],
    });
  });
});

it("an outage at a dropped session's old time keeps the drop's strike and removes only the one for not coming", async () => {
  const at = new Date(Date.now() - 400 * 24 * HOUR_MS);
  const plan = await seedLivePlan([at]);
  for (const cause of [
    "EXPERT_REPEAT_DROP",
    "EXPERT_SHORT_NOTICE_DROP",
    "EXPERT_NO_SHOW",
  ] as const) {
    await recordExpertStrike(prisma, {
      expertProfileId: plan.host.expertProfileId,
      cause,
      appointmentId: plan.appointmentId,
      occurrenceIds: [plan.occurrenceIds[0]],
    });
  }
  const since = new Date(at.getTime() - HOUR_MS);
  expect(await countExpertStrikes(plan.host.expertProfileId, since)).toBe(3);

  const { id } = await incidentOver(at, plan.host.userId);

  expect(await countExpertStrikes(plan.host.expertProfileId, since)).toBe(2);
  await prisma.platformIncident.delete({ where: { id } });
});
