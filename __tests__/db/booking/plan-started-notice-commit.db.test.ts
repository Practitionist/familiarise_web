/**
 * A plan's first approval commits the learner's started bell and required
 * MENTORSHIP_STARTED email with it, on real Postgres, through both approval
 * doors: the allocator (requested times, placed by hand, placed automatically)
 * and the detail PATCH. A stop after the commit loses neither, a failed email
 * write or template rolls the approval back, and no later approval of the same
 * plan (a retry, a re-allocation, a whole-plan reschedule, the other door, a
 * race) stages a second one. Collaborators are not on this path: a mentorship
 * plan has none, and the learner is the notice's only recipient.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
  seedPaidMentorship,
  type SeededLearner,
  type SeededHost,
} from "./harness";
import {
  bellRows,
  EMAIL_FAULTS,
  emailRows,
  expectEmailCommitsWithChange,
  requiredFor,
  seedFundingOrg,
} from "./harness-email-commit";
import { halfHourStarts, publishEveryHour } from "./harness-host";
import { largestTransactionOf } from "./harness-statements";
import { sessionUser } from "./harness-session";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).authAsSessionUser(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/novu/client", () => ({
  __esModule: true,
  isNovuConfigured: () => true,
  getNovuClient: () => ({ trigger: vi.fn(), triggerBulk: vi.fn() }),
}));
// Nothing is attempted after a commit, as if the worker stopped there.
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).markupEmailMock(),
);
vi.mock("../../../lib/email/deliver", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).stageFaultMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).chatRevocationMock(),
);
/** While on, the detail door's first step after its commit throws, as a stopped worker would. */
const mockAfterCommit = vi.hoisted(() => ({ fail: false }));
vi.mock("../../../lib/booking/backup-interest", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/backup-interest")
  >("../../../lib/booking/backup-interest")),
  flushBackupInterestNotices: async () => {
    if (mockAfterCommit.fail) throw new Error("stopped after the commit");
  },
}));
vi.mock("../../../actions/stream/chat/channel.action", () => ({
  __esModule: true,
  createDirectMessageChannel: vi.fn(async () => undefined),
}));

import { allocate } from "../../../lib/booking/allocation";
import { PATCH as patchPlan } from "../../../app/api/bookings/mentorships/[mentorshipId]/route";
import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { learnerCancels } from "./harness-class-series";

const STARTED = "MENTORSHIP_STARTED";
const STARTED_BELL = "mentorship-started";

interface Plan {
  host: SeededHost;
  learner: SeededLearner;
  mentorshipId: string;
  appointmentId: string;
}

/** A paid plan request, PENDING, whose learner holds one requested session five days ahead. */
async function requestedPlan(organizationId?: string): Promise<Plan> {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const startsAt = futureAt(5, 10);
  const booking = await seedOneToOne(
    "mentorship",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "PENDING",
      isTentative: true,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  if (organizationId) {
    await prisma.appointment.update({
      where: { id: booking.appointmentId },
      data: { organizationId },
    });
  }
  return {
    host,
    learner,
    mentorshipId: booking.mentorshipId!,
    appointmentId: booking.appointmentId,
  };
}

/** A paid weekly plan, PENDING, with nothing placed: the expert places its first week. */
async function unplacedPlan(): Promise<Plan> {
  const host = await seedHost();
  await publishEveryHour(host);
  const learner = await seedLearner();
  const sub = await seedPaidMentorship(host, learner, futureAt(3, 0), {
    sessionsPerWeek: 1,
    totalSessions: 4,
    firstCycleDays: 7,
  });
  return { host, learner, ...sub };
}

const actAs = (session: Record<string, unknown>) => {
  sessionUser.current = session;
  sessionUser.privileged = false;
};
const actAsHost = (plan: Plan) =>
  actAs({
    id: plan.host.userId,
    role: "EXPERT",
    expertProfileId: plan.host.expertProfileId,
    learnerProfileId: null,
    name: "Host",
  });

/** The detail door: the expert PATCHes the plan to `status`. */
async function decide(plan: Plan, status: "APPROVED" | "REJECTED") {
  actAsHost(plan);
  const res = await patchPlan(
    new NextRequest(
      `http://localhost/api/bookings/mentorships/${plan.mentorshipId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ status }),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ mentorshipId: plan.mentorshipId }) },
  );
  return { status: res.status, body: (await res.json()) as unknown };
}
const detailApprove = (plan: Plan) => decide(plan, "APPROVED");

/** The allocator door the request inbox's Approve uses: the learner's requested times. */
const approveRequested = (plan: Plan, idempotencyKey?: string) =>
  allocate({
    eventType: "mentorship",
    eventId: plan.mentorshipId,
    mode: "requested",
    idempotencyKey,
    actorUserId: plan.host.userId,
  });

/** The expert places one session by hand, `days` ahead at 10:00 UTC. */
const placeByHand = (plan: Plan, days: number, topUp = false) =>
  allocate({
    eventType: "mentorship",
    eventId: plan.mentorshipId,
    mode: "manual",
    slots: halfHourStarts(futureAt(days, 10)),
    override: true,
    topUp,
    actorUserId: plan.host.userId,
    idempotencyKey: randomUUID(),
  });

const statusOf = async (plan: Plan) =>
  (
    await prisma.mentorship.findUniqueOrThrow({
      where: { id: plan.mentorshipId },
      select: { status: true },
    })
  ).status;

const startedRows = (plan: Plan) =>
  emailRows(STARTED, `mentorship:${plan.mentorshipId}`);
const startedBells = (plan: Plan) =>
  bellRows(STARTED_BELL, [plan.learner.userId])();
const toldOnce = (plan: Plan) => requiredFor([plan.learner.userId]);
/** What the started bell carries, which the inbox tabs filter on. */
const startedBellPayload = async (plan: Plan) =>
  (
    await prisma.notificationOutbox.findFirstOrThrow({
      where: {
        workflowId: STARTED_BELL,
        recipients: { has: plan.learner.userId },
      },
      select: { payload: true },
    })
  ).payload;

const countBy = (keys: string[]) =>
  keys.reduce<Record<string, number>>(
    (acc, key) => ({ ...acc, [key]: (acc[key] ?? 0) + 1 }),
    {},
  );

/** Every email and bell staged for one user, counted by type. */
async function received(userId: string) {
  const [emails, bells] = await Promise.all([
    prisma.emailOutbox.findMany({
      where: { deliveryUserId: userId },
      select: { emailType: true },
    }),
    prisma.notificationOutbox.findMany({
      where: { recipients: { has: userId } },
      select: { workflowId: true },
    }),
  ]);
  return {
    emails: countBy(emails.map((e) => e.emailType)),
    bells: countBy(bells.map((b) => b.workflowId)),
  };
}

const succeeded = (result: { success: boolean }) =>
  expect(result).toMatchObject({ success: true });

describe("the allocator's first approval of a plan", () => {
  it("commits the started bell and the learner's required email, which a stop after the commit keeps", async () => {
    const plan = await requestedPlan();

    succeeded(await approveRequested(plan));

    expect(await statusOf(plan)).toBe("APPROVED");
    expect(await startedRows(plan)).toEqual(toldOnce(plan));
    expect(await startedBells(plan)).toBe(1);
    const row = await prisma.emailOutbox.findFirstOrThrow({
      where: { emailType: STARTED, deliveryUserId: plan.learner.userId },
      select: { status: true, htmlBody: true },
    });
    expect(row.status).toBe("PENDING");
    expect(row.htmlBody).toContain("/dashboard/go/client/appointments");
    expect(await startedBellPayload(plan)).toMatchObject({
      scope: "personal",
      organizationId: null,
    });
  });

  it.each(EMAIL_FAULTS)(
    "with the email's %s failing, rolls the approval back for the retry, which writes everything once",
    async (fault) => {
      const plan = await requestedPlan();
      await expectEmailCommitsWithChange(
        {
          emailType: STARTED,
          run: () => approveRequested(plan),
          status: () => statusOf(plan),
          before: "PENDING",
          after: "APPROVED",
          rows: () => startedRows(plan),
          expected: toldOnce(plan),
          bells: () => startedBells(plan),
          failed: async (outcome) =>
            expect(await outcome).toMatchObject({
              success: false,
              httpStatus: 500,
            }),
          afterRetry: async () => {
            expect(await startedBells(plan)).toBe(1);
            expect(
              await prisma.appointmentOccurrence.count({
                where: { appointmentId: plan.appointmentId, isTentative: true },
              }),
            ).toBe(0);
          },
          // The stored times are taken now, so a second approval is refused.
          again: async (outcome) =>
            expect(await outcome).toMatchObject({ success: false }),
        },
        fault,
      );
      expect(
        await prisma.bookingStatusHistory.count({
          where: { entityId: plan.mentorshipId, toStatus: "APPROVED" },
        }),
      ).toBe(1);
    },
  );
});

describe("the detail door's approval of a plan", () => {
  it("commits the started bell and email with the approval, which a stop after the commit keeps; a second PATCH stages nothing", async () => {
    const plan = await requestedPlan();

    mockAfterCommit.fail = true;
    const first = await detailApprove(plan).finally(() => {
      mockAfterCommit.fail = false;
    });
    const again = await detailApprove(plan);

    expect(first.status).toBe(500);
    expect(again).toMatchObject({
      status: 200,
      body: { message: "Already approved" },
    });
    expect(await startedRows(plan)).toEqual(toldOnce(plan));
    expect(await startedBells(plan)).toBe(1);
  });

  it.each(EMAIL_FAULTS)(
    "with the email's %s failing, answers 500 and leaves the plan PENDING for the retry",
    async (fault) => {
      const plan = await requestedPlan();
      await expectEmailCommitsWithChange(
        {
          emailType: STARTED,
          run: () => detailApprove(plan),
          status: () => statusOf(plan),
          before: "PENDING",
          after: "APPROVED",
          rows: () => startedRows(plan),
          expected: toldOnce(plan),
          bells: () => startedBells(plan),
          failed: async (outcome) =>
            expect(await outcome).toMatchObject({ status: 500 }),
          retried: (outcome) => expect(outcome).toMatchObject({ status: 200 }),
          again: async (outcome) =>
            expect(await outcome).toMatchObject({
              body: { message: "Already approved" },
            }),
        },
        fault,
      );
    },
  );
});

describe("never a second started email for one plan", () => {
  it("a same-key retry of the allocator's approval replays it and stages nothing", async () => {
    const plan = await requestedPlan();
    const key = randomUUID();

    succeeded(await approveRequested(plan, key));
    succeeded(await approveRequested(plan, key));

    expect(await startedRows(plan)).toEqual(toldOnce(plan));
  });

  it("the detail door after the allocator, or the allocator after the detail door, stages nothing", async () => {
    const viaAllocator = await requestedPlan();
    succeeded(await approveRequested(viaAllocator));
    expect(await detailApprove(viaAllocator)).toMatchObject({ status: 200 });

    const viaDetail = await requestedPlan();
    const approved = await detailApprove(viaDetail);
    expect(approved.status).toBe(200);
    // The expert's answer names the plan only: the learner's staged bell and email stay on the server.
    expect(Object.keys(approved.body as object).sort()).toEqual([
      "data",
      "duplicate",
      "refund",
    ]);
    expect(JSON.stringify(approved.body)).not.toMatch(
      /<html|htmlBody|"bells"|"emails"/,
    );
    succeeded(await placeByHand(viaDetail, 12, true));

    for (const plan of [viaAllocator, viaDetail]) {
      expect(await startedRows(plan)).toEqual(toldOnce(plan));
      expect(await startedBells(plan)).toBe(1);
    }
  });

  const decline = async (plan: Plan) => {
    expect((await decide(plan, "REJECTED")).status).toBe(200);
  };
  const expire = async (plan: Plan) => {
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { status: "EXPIRED" },
    });
  };

  it.each([
    ["REJECTED", decline],
    ["EXPIRED", expire],
  ] as const)(
    "a %s request is never approved, so it never starts",
    async (status, close) => {
      const plan = await requestedPlan();
      await close(plan);

      expect(await approveRequested(plan)).toMatchObject({ success: false });
      expect((await detailApprove(plan)).status).not.toBe(200);

      expect(await statusOf(plan)).toBe(status);
      expect(await startedRows(plan)).toEqual([]);
      expect(await startedBells(plan)).toBe(0);
    },
  );

  it("a plan approved before history was kept starts no email when it is allocated again", async () => {
    const plan = await unplacedPlan();
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { status: "APPROVED" },
    });

    succeeded(await placeByHand(plan, 4));

    expect(await startedRows(plan)).toEqual([]);
    expect(await startedBells(plan)).toBe(0);
  });

  it.each([1, 2, 3])(
    "the allocator and the detail door approving together send one email and one bell (round %i)",
    async () => {
      const plan = await requestedPlan();

      const [viaAllocator, viaDetail] = await Promise.allSettled([
        approveRequested(plan),
        detailApprove(plan),
      ]);

      expect(viaAllocator.status).toBe("fulfilled");
      expect(viaDetail.status).toBe("fulfilled");
      expect(await statusOf(plan)).toBe("APPROVED");
      expect(await startedRows(plan)).toEqual(toldOnce(plan));
      expect(await startedBells(plan)).toBe(1);
    },
  );

  it("two allocations approving together send one email and one bell", async () => {
    const plan = await requestedPlan();

    const outcomes = await Promise.all([
      approveRequested(plan, randomUUID()),
      approveRequested(plan, randomUUID()),
    ]);

    expect(outcomes.filter((o) => o.success)).toHaveLength(1);
    expect(await startedRows(plan)).toEqual(toldOnce(plan));
    expect(await startedBells(plan)).toBe(1);
  });
});

describe("what a learner receives over a mentorship's life", () => {
  it("approved with requested times: the started email and bell, and the booked bell", async () => {
    const plan = await requestedPlan();

    succeeded(await approveRequested(plan));

    expect(await received(plan.learner.userId)).toEqual({
      emails: { [STARTED]: 1 },
      bells: { [STARTED_BELL]: 1, "appointment-booked": 1 },
    });
  });

  it.each([
    ["by hand", (plan: Plan) => placeByHand(plan, 4)],
    [
      "automatically",
      (plan: Plan) =>
        allocate({
          eventType: "mentorship",
          eventId: plan.mentorshipId,
          mode: "auto",
          actorUserId: plan.host.userId,
        }),
    ],
  ])(
    "first sessions placed %s: the started email and the booked email, each once",
    async (_how, place) => {
      const plan = await unplacedPlan();

      succeeded(await place(plan));

      expect(await received(plan.learner.userId)).toEqual({
        emails: { [STARTED]: 1, APPOINTMENT_BOOKED: 1 },
        bells: { [STARTED_BELL]: 1, "appointment-booked": 1 },
      });
    },
  );

  it("a later re-allocation: one more booked bell, no email", async () => {
    const plan = await unplacedPlan();
    succeeded(await placeByHand(plan, 4));

    succeeded(await placeByHand(plan, 11, true));

    expect(await received(plan.learner.userId)).toEqual({
      emails: { [STARTED]: 1, APPOINTMENT_BOOKED: 1 },
      bells: { [STARTED_BELL]: 1, "appointment-booked": 2 },
    });
  });

  it("a whole-plan reschedule approved again: the re-placed session's booked email and bell, no second started one", async () => {
    const plan = await requestedPlan();
    succeeded(await approveRequested(plan));
    actAs({
      id: plan.learner.userId,
      role: "LEARNER",
      learnerProfileId: plan.learner.learnerProfileId,
      expertProfileId: null,
      name: "Learner",
    });
    const released = await reschedule(
      new NextRequest(
        `http://localhost/api/appointments/${plan.appointmentId}/reschedule`,
        { method: "POST" },
      ),
      { params: Promise.resolve({ appointmentId: plan.appointmentId }) },
    );
    expect(released.status).toBe(200);
    expect(await statusOf(plan)).toBe("APPROVED");

    succeeded(await placeByHand(plan, 8));

    expect(await statusOf(plan)).toBe("APPROVED");
    expect(await received(plan.learner.userId)).toEqual({
      emails: { [STARTED]: 1, APPOINTMENT_BOOKED: 1 },
      bells: { [STARTED_BELL]: 1, "appointment-booked": 2 },
    });
  });

  it("a cancellation after the start: the cancellation's own email and bell, and no second started one", async () => {
    const plan = await requestedPlan();
    succeeded(await approveRequested(plan));

    expect(
      (await learnerCancels(plan.learner, plan.appointmentId)).status,
    ).toBe(200);

    expect(await received(plan.learner.userId)).toEqual({
      emails: { [STARTED]: 1, APPOINTMENT_CANCELLED: 1 },
      bells: {
        [STARTED_BELL]: 1,
        "appointment-booked": 1,
        "appointment-cancelled": 1,
      },
    });
  });
});

describe("an organisation-funded plan", () => {
  it("tells only the attending member, required, linked to the organisation's appointments", async () => {
    const org = await seedFundingOrg();
    const [owner, maintainer] = [await seedLearner(), await seedLearner()];
    await prisma.orgMembership.createMany({
      data: [
        { userId: owner.userId, organizationId: org.id, role: "OWNER" },
        {
          userId: maintainer.userId,
          organizationId: org.id,
          role: "MAINTAINER",
        },
      ],
    });
    const plan = await requestedPlan(org.id);

    succeeded(await approveRequested(plan));

    expect(await startedRows(plan)).toEqual(toldOnce(plan));
    expect(await startedBells(plan)).toBe(1);
    const { htmlBody } = await prisma.emailOutbox.findFirstOrThrow({
      where: { emailType: STARTED, deliveryUserId: plan.learner.userId },
      select: { htmlBody: true },
    });
    expect(htmlBody).toContain(
      `/dashboard/organization/${org.id}/appointments`,
    );
    expect(await startedBellPayload(plan)).toMatchObject({
      scope: "org",
      organizationId: org.id,
    });
    for (const member of [owner, maintainer]) {
      expect(await received(member.userId)).toEqual({ emails: {}, bells: {} });
    }
    // The expert who approved hears only the booking, never the learner's start.
    expect(await received(plan.host.userId)).toEqual({
      emails: {},
      bells: { "appointment-booked": 1 },
    });
  });
});

describe("statements in each approval's transaction", () => {
  it("the allocator's first approval, a later allocation, and the detail approval", async () => {
    const plan = await requestedPlan();
    const firstApproval = await largestTransactionOf(() =>
      approveRequested(plan),
    );
    const later = await largestTransactionOf(() => placeByHand(plan, 12, true));
    const viaDetail = await requestedPlan();
    const detail = await largestTransactionOf(() => detailApprove(viaDetail));

    // Without the notices: 41, 67 and 45. A later allocation pays one history read,
    // and each pays one read of extended rooms in the busy check. The detail approval
    // also pays the one statement that locks the times it confirms.
    expect({ firstApproval, later, detail }).toEqual({
      firstApproval: 41 + 11,
      later: 67 + 2,
      detail: 45 + 10,
    });
  });
});
