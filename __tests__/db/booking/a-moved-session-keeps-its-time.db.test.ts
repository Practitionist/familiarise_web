/**
 * Someone asks to move a session: until the other side accepts, it keeps its
 * time on real rows, booked and joinable. Accepting moves it in one commit;
 * every other ending leaves the booking exactly as it was. Two people acting on
 * one move at the same moment, each on a connection of its own: one counts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Liquid } from "liquidjs";
import prisma, { type Tx } from "../../../lib/prisma";
import { NOVU_WORKFLOW_TEMPLATES } from "../../../lib/novu/templates";
import { holdOpen, waitOrAnswered } from "../erasure-harness";
import { futureAt, HOUR_MS, seedLearner, seedOneToOne } from "./harness";
import { sessionUser, stageFault } from "./harness-edges";
import { hoursAhead, publishEveryHour } from "./harness-host";
import {
  answerMove,
  asReleasedFirst,
  askToMove,
  lapse,
  movedState,
  placeTime,
  seedPaidSession,
  signIn,
  withdrawMove,
  type PaidSession,
} from "./harness-moves";
import { seedLivePlan } from "./harness-plan-sessions";

vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).authHelpersMock()),
  isPrivileged: (role: unknown) => role === "STAFF",
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).rateLimitMock(),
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
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);

import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { grantPlatformReschedule } from "../../../lib/booking/platform-reschedule";
import {
  countOpenRequestsForCap,
  countRequestsToAnswer,
} from "../../../lib/data/needs-you";
import { readRequestsInbox } from "../../../lib/data/requests-inbox";
import { readAppointmentDetail } from "../../../lib/data/appointment-detail";
import { GET as listSupportRequests } from "../../../app/api/support/requests/route";
import { SESSION_GONE_TEXT } from "../../../lib/booking/reschedule-proposals";
import { dropSessionToPlan } from "../../../lib/booking/session-drop";
import { lapseApprovedRequest } from "../../../lib/booking/lapse-approved-request";
import { restoreRescheduledBooking } from "../../../lib/booking/reschedule-restore";
import { transitionRescheduleRequest } from "../../../lib/booking/transitions";
import { cleanupTentativeOccurrences } from "../../../scripts/appointments/cleanup-tentative-occurrences";
import { expireRescheduleProposals } from "../../../scripts/appointments/expire-reschedule-proposals";
import { expireStaleRequests } from "../../../scripts/appointments/expire-stale-requests";

const DAY_MS = 24 * HOUR_MS;
const OLD = () => futureAt(6, 10);
const NEW = () => futureAt(8, 12);

afterEach(() => {
  vi.useRealTimers();
  stageFault.emailType = null;
});

/** The session as it was booked. */
const booked = (b: PaidSession, startsAt = b.startsAt) => [
  {
    id: b.occurrenceId,
    startsAt,
    completionStatus: "SCHEDULED",
    isTentative: false,
  },
];

/** Another learner's confirmed booking at the same hour, as checkout writes it. */
const takeThatHour = async (b: PaidSession, startsAt = b.startsAt) =>
  seedOneToOne(
    "consultation",
    b.host,
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );

async function staffAsks(b: PaidSession) {
  const staff = await seedLearner();
  sessionUser.current = {
    id: staff.userId,
    role: "STAFF",
    learnerProfileId: null,
    expertProfileId: null,
    name: "Support",
  };
  const request = new NextRequest(
    `http://localhost/api/appointments/${b.appointmentId}/reschedule`,
    {
      method: "POST",
      body: JSON.stringify({ reason: "The learner rang us" }),
      headers: { "Content-Type": "application/json" },
    },
  );
  grantPlatformReschedule(request, randomUUID());
  return reschedule(request, {
    params: Promise.resolve({ appointmentId: b.appointmentId }),
  });
}

describe.each(["consultation", "mentorship"] as const)(
  "a %s someone asks to move",
  (kind) => {
    it.each([
      ["the expert proposes a time", "expert", true],
      ["the learner says any time works", "learner", false],
    ] as const)(
      "stays booked at its time when %s, and the host's hour stays taken",
      async (_, side, named) => {
        const b = await seedPaidSession(kind, OLD());
        const before = await movedState(b.appointmentId);

        const asked = await askToMove(side, b, named ? { to: NEW() } : {});

        expect(asked.status).toBe(200);
        const open = await movedState(b.appointmentId);
        expect(open.sessions).toEqual(booked(b));
        expect(open.status).toBe("APPROVED");
        expect(open.requestedAt).toEqual(before.requestedAt);
        expect(open.move).toMatchObject({
          status: "PENDING_REVIEW",
          openForAppointmentId: b.appointmentId,
        });
        // The overlap constraint itself refuses a second booking of that hour.
        await expect(takeThatHour(b)).rejects.toThrow(
          /occurrence_no_confirmed_overlap/,
        );
        // The time asked for is held by nobody.
        await expect(takeThatHour(b, NEW())).resolves.toBeDefined();
      },
    );

    it.each(["decline", "withdraw", "expiry"] as const)(
      "ends by %s with nothing changed and no move used up",
      async (ending) => {
        const b = await seedPaidSession(kind, OLD());
        await prisma.expertEarnings.create({
          data: {
            expertProfileId: b.host.expertProfileId,
            paymentId: b.paymentId,
            grossAmountPaise: BigInt(100_000),
            platformFeePaise: BigInt(20_000),
            expertSharePaise: BigInt(80_000),
            status: "PENDING",
            holdUntilAt: new Date(b.startsAt.getTime() + 3 * DAY_MS),
          },
        });
        const money = () =>
          prisma.payment.findUniqueOrThrow({
            where: { id: b.paymentId },
            select: {
              paymentStatus: true,
              refundOwedKey: true,
              earnings: { select: { status: true, holdUntilAt: true } },
              refunds: { select: { id: true } },
            },
          });
        const [before, paid] = [
          await movedState(b.appointmentId),
          await money(),
        ];
        expect((await askToMove("expert", b, { to: NEW() })).status).toBe(200);
        expect(await money()).toEqual(paid);

        if (ending === "decline") {
          const answered = await answerMove("learner", b, "decline");
          expect(answered).toMatchObject({ status: 200, outcome: "DECLINED" });
        } else if (ending === "withdraw") {
          expect((await withdrawMove("expert", b)).status).toBe(200);
        } else {
          await lapse(b.appointmentId);
          const run = await expireRescheduleProposals({ maxPerRun: 25 });
          expect(run.errors).toEqual([]);
        }

        const after = await movedState(b.appointmentId);
        expect(after.sessions).toEqual(before.sessions);
        expect(after.status).toBe(before.status);
        expect(after.requestedAt).toEqual(before.requestedAt);
        expect(after.move!.restoredAt).not.toBeNull();
        expect(after.move!.openForAppointmentId).toBeNull();
        expect(await money()).toEqual(paid);
      },
    );

    it("moves in one commit when the learner accepts, even to an hour that overlaps its own", async () => {
      const b = await seedPaidSession(kind, OLD());
      const half = new Date(b.startsAt.getTime() + HOUR_MS / 2);
      expect((await askToMove("expert", b, { to: half })).status).toBe(200);

      const answered = await answerMove("learner", b, "accept");

      expect(answered.status).toBe(200);
      const after = await movedState(b.appointmentId);
      expect(after.sessions).toEqual([
        {
          id: expect.any(String),
          startsAt: half,
          completionStatus: "SCHEDULED",
          isTentative: false,
        },
      ]);
      expect(after.status).toBe("APPROVED");
      expect(after.move).toMatchObject({
        status: "ACCEPTED",
        restoredAt: null,
      });
    });

    it("answers 'time taken' when the proposed hour went meanwhile, and stays where it was", async () => {
      const b = await seedPaidSession(kind, OLD());
      await askToMove("expert", b, { to: NEW() });
      await takeThatHour(b, NEW());

      const answered = await answerMove("learner", b, "accept");

      expect(answered.status).toBe(409);
      expect(["TIMES_TAKEN", "SLOT_TAKEN"]).toContain(answered.code);
      const after = await movedState(b.appointmentId);
      expect(after.sessions).toEqual(booked(b));
      expect(after.move!.status).toBe("PENDING_REVIEW");
    });

    it.each(["by hand", "with Auto"] as const)(
      "is placed %s by the expert when any time works, and its old hour is free",
      async (how) => {
        const b = await seedPaidSession(kind, OLD());
        await askToMove("learner", b);

        const placed = await placeTime(
          b,
          how === "by hand" ? NEW() : "auto",
          1,
        );

        expect(placed.error).toBeUndefined();
        expect(placed.success).toBe(true);
        const after = await movedState(b.appointmentId);
        expect(after.sessions).toHaveLength(1);
        expect(after.sessions[0]!.id).not.toBe(b.occurrenceId);
        expect(after.sessions[0]).toMatchObject({
          completionStatus: "SCHEDULED",
          isTentative: false,
        });
        if (how === "by hand") {
          expect(after.sessions[0]!.startsAt).toEqual(NEW());
          await expect(takeThatHour(b)).resolves.toBeDefined();
        }
        expect(after.move!.status).toBe("ACCEPTED");
      },
    );

    it("keeps its time when the expert places another after the deadline, before any job ran", async () => {
      const b = await seedPaidSession(kind, OLD());
      await askToMove("learner", b);
      await lapse(b.appointmentId);

      const placed = await placeTime(b, NEW(), 1);

      expect(placed.success).toBe(false);
      expect((await movedState(b.appointmentId)).sessions).toEqual(booked(b));
    });

    it("is left alone by every job that ends or refunds a booking", async () => {
      const b = await seedPaidSession(kind, OLD());
      await askToMove("expert", b, { to: NEW() });
      const old = new Date(Date.now() - 20 * DAY_MS);
      await prisma.$executeRaw`UPDATE "AppointmentOccurrence" SET "updatedAt" = ${old} WHERE id = ${b.occurrenceId}::uuid`;
      await prisma.$executeRaw`UPDATE "Consultation" SET "requestedAt" = ${old}, "updatedAt" = ${old} WHERE id = ${b.consultationId}::uuid`;
      await prisma.$executeRaw`UPDATE "Mentorship" SET "requestedAt" = ${old}, "updatedAt" = ${old} WHERE id = ${b.mentorshipId}::uuid`;

      await cleanupTentativeOccurrences();
      await expireStaleRequests();
      await expireRescheduleProposals();

      const after = await movedState(b.appointmentId);
      expect(after.sessions).toEqual(booked(b));
      expect(after.status).toBe("APPROVED");
      expect(after.move!.status).toBe("PENDING_REVIEW");
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: b.paymentId },
        select: { refundOwedKey: true, _count: { select: { refunds: true } } },
      });
      expect(payment).toEqual({ refundOwedKey: null, _count: { refunds: 0 } });
    });
  },
);

describe("the session while the answer is out", () => {
  it("can be joined at its time once nobody answered, and a late yes moves nothing", async () => {
    // Asked with 20 hours' notice, so the answer is due 15 minutes before the start.
    const startsAt = hoursAhead(20);
    const b = await seedPaidSession("consultation", startsAt);
    expect((await askToMove("expert", b, { to: NEW() })).status).toBe(200);
    const meeting = await prisma.meeting.create({
      data: {
        streamCallId: `session-${randomUUID()}`,
        appointmentOccurrenceId: b.occurrenceId,
      },
    });
    vi.useFakeTimers({
      toFake: ["Date"],
      now: startsAt.getTime() - 5 * 60_000,
    });

    const { resolveMeetingAccess } =
      await import("../../../lib/meetings/access");
    const door = await resolveMeetingAccess(
      meeting.streamCallId,
      b.learner.userId,
    );
    // No consent is on file, which is asked only of a person the booking lets in.
    expect(door).toMatchObject({ code: "CONSENT_REQUIRED" });
    const late = await answerMove("learner", b, "accept");
    expect(late).toMatchObject({ status: 409, code: "PROPOSAL_EXPIRED" });
    const page = await readAppointmentDetail(b.appointmentId);
    expect(page!.appointment.rescheduleRequests).toEqual([]);

    // The job runs only after the session was held: it closes the request, nothing else.
    await prisma.appointmentOccurrence.update({
      where: { id: b.occurrenceId },
      data: { completionStatus: "COMPLETED" },
    });
    await expireRescheduleProposals({ maxPerRun: 25 });
    const after = await movedState(b.appointmentId);
    expect(after.sessions).toEqual([
      { ...booked(b)[0], completionStatus: "COMPLETED" },
    ]);
    expect(after.move!.status).toBe("EXPIRED");
  });

  it("can be asked to move again the moment the last request lapsed", async () => {
    const b = await seedPaidSession("consultation", OLD());
    await askToMove("expert", b, { to: NEW() });
    expect(await askToMove("expert", b, { to: NEW() })).toMatchObject({
      status: 409,
      code: "RESCHEDULE_ALREADY_OPEN",
    });
    await lapse(b.appointmentId);

    expect((await askToMove("expert", b, { to: NEW() })).status).toBe(200);
  });

  it("sits with the side that answers it, and is never counted as a new request", async () => {
    const b = await seedPaidSession("consultation", OLD());
    const expert = { expertProfileId: b.host.expertProfileId };
    await askToMove("learner", b);
    expect(await countRequestsToAnswer(expert)).toBe(1);
    expect(await countOpenRequestsForCap(b.host.expertProfileId)).toBe(0);
    const { rows } = await readRequestsInbox({
      ...expert,
      type: "consultation",
      sort: "priority",
      page: 1,
    } as Parameters<typeof readRequestsInbox>[0]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rescheduledSlotCount: 1,
      tentativeSlotCount: 1,
      bucket: "this-week",
      presentation: {
        request: { status: "APPROVED" },
        reschedule: { by: "REQUESTER" },
      },
    });

    await withdrawMove("learner", b);
    await askToMove("expert", b, { to: NEW() });
    expect(await countRequestsToAnswer(expert)).toBe(0);
  });
});

it("one session of a plan moves and the others keep their times and numbers", async () => {
  const first = futureAt(3, 10);
  const second = futureAt(10, 10);
  const plan = await seedLivePlan([first, second]);
  await publishEveryHour(plan.host);
  const moved = plan.occurrenceIds[1]!;
  const to = futureAt(11, 15);

  expect(
    (await askToMove("expert", plan, { to, slotIds: [moved] })).status,
  ).toBe(200);
  const open = await movedState(plan.appointmentId);
  expect(open.sessions.map((s) => s.startsAt)).toEqual([first, second]);
  expect(open.sessions.every((s) => !s.isTentative)).toBe(true);

  expect((await answerMove("learner", plan, "accept")).status).toBe(200);
  const rows = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId: plan.appointmentId, deletedAt: null },
    orderBy: { ordinal: "asc" },
    select: { ordinal: true, startsAt: true, completionStatus: true },
  });
  expect(rows).toEqual([
    { ordinal: 1, startsAt: first, completionStatus: "SCHEDULED" },
    { ordinal: 2, startsAt: to, completionStatus: "SCHEDULED" },
  ]);
});

it("a room opened early stays on record when its session moves, so its call can be ended", async () => {
  const b = await seedPaidSession("consultation", OLD());
  await askToMove("expert", b, { to: NEW() });
  const meeting = await prisma.meeting.create({
    data: {
      streamCallId: `session-${randomUUID()}`,
      appointmentOccurrenceId: b.occurrenceId,
    },
  });

  expect((await answerMove("learner", b, "accept")).status).toBe(200);

  const kept = await prisma.meeting.findUnique({
    where: { id: meeting.id },
    select: {
      endedAt: true,
      occurrence: { select: { completionStatus: true, deletedAt: true } },
    },
  });
  // Still open for `reconcile-orphaned-sessions`, which ends the call once its booked end passed.
  expect(kept).toEqual({
    endedAt: null,
    occurrence: { completionStatus: "CANCELLED", deletedAt: expect.any(Date) },
  });
  expect((await movedState(b.appointmentId)).sessions).toHaveLength(1);
  // The old row is history: support's list names the time the session has now.
  await prisma.supportCase.create({
    data: {
      referenceNumber: `T-${randomUUID().slice(0, 12)}`,
      scopeKey: randomUUID(),
      title: "Where do I join?",
      description: "The room did not open",
      category: "OTHER",
      requesterUserId: b.learner.userId,
      submitterUserId: b.learner.userId,
      appointmentId: b.appointmentId,
    },
  });
  signIn("learner", b);
  const listed = await listSupportRequests(
    new NextRequest("http://localhost/api/support/requests"),
  );
  expect(await listed.json()).toMatchObject({
    data: [{ appointment: { startsAt: NEW().toISOString() } }],
  });
});

describe("a plan session dropped after its move's deadline", () => {
  /** The learner or the expert asked to move the second of two sessions, nobody answered, and the expert dropped it. */
  async function droppedAfterDeadline(asks: "learner" | "expert") {
    const plan = await seedLivePlan([futureAt(3, 10), futureAt(10, 10)]);
    await publishEveryHour(plan.host);
    const moving = plan.occurrenceIds[1]!;
    expect((await askToMove(asks, plan, { slotIds: [moving] })).status).toBe(
      200,
    );
    await lapse(plan.appointmentId);
    await dropSessionToPlan({
      appointmentId: plan.appointmentId,
      occurrenceId: moving,
      actorUserId: plan.host.userId,
      expertProfileId: plan.host.expertProfileId,
      acceptsStrike: true,
    });
    const notices = () =>
      prisma.notificationOutbox.count({
        where: {
          workflowId: "appointment-rescheduled",
          recipients: { has: plan.learner.userId },
        },
      });
    return { plan, moving, notices, before: await notices() };
  }

  it.each([
    ["the learner takes the request back", "learner", "withdraw"],
    ["the expert turns the request down", "learner", "decline"],
    ["the learner turns the expert's request down", "expert", "decline"],
  ] as const)("%s: nobody reads that it stands", async (_, asks, how) => {
    const { plan, moving, notices, before } = await droppedAfterDeadline(asks);
    const answer =
      how === "withdraw"
        ? await withdrawMove(asks, plan)
        : await answerMove(
            asks === "learner" ? "expert" : "learner",
            plan,
            "decline",
          );

    expect(answer.status).toBe(200);
    expect(answer.message).toContain(SESSION_GONE_TEXT);
    expect(answer.message).not.toMatch(/keeps|original time/);
    expect(answer.outcome).not.toBe("RELEASED");
    expect(await notices()).toBe(before);
    const after = await movedState(plan.appointmentId);
    expect(after.move!.openForAppointmentId).toBeNull();
    expect(after.sessions.find((s) => s.id === moving)).toMatchObject({
      completionStatus: "CANCELLED",
    });
  });
});

it("a plan an earlier build is moving is listed once in Requests and counted once", async () => {
  const plan = await seedLivePlan([futureAt(-7, 10), futureAt(6, 10)]);
  await prisma.appointmentOccurrence.update({
    where: { id: plan.occurrenceIds[0] },
    data: { completionStatus: "COMPLETED" },
  });
  await askToMove("learner", plan, { slotIds: [plan.occurrenceIds[1]!] });
  await asReleasedFirst(plan.appointmentId, { wholeBooking: false });

  const { rows, meta } = await readRequestsInbox({
    expertProfileId: plan.host.expertProfileId,
    type: "mentorship",
    sort: "priority",
    page: 1,
  } as Parameters<typeof readRequestsInbox>[0]);

  expect(rows.map((row) => row.id)).toEqual([plan.mentorshipId]);
  expect(meta).toMatchObject({ total: 1, counts: { mentorship: 1 } });
});

it("an approval nobody paid for ends with its open move closed", async () => {
  const b = await seedPaidSession("consultation", OLD());
  await askToMove("learner", b);
  await prisma.consultation.update({
    where: { id: b.consultationId! },
    data: { status: "APPROVED_PENDING_PAYMENT" },
  });
  await prisma.payment.update({
    where: { id: b.paymentId },
    data: { paymentStatus: "EXPIRED" },
  });

  const ended = await prisma.$transaction((tx) =>
    lapseApprovedRequest(tx, {
      kind: "consultation",
      id: b.consultationId!,
      reason: "PAYMENT_LAPSED",
      actorUserId: null,
    }),
  );

  expect(ended.moved).toBe(1);
  expect((await movedState(b.appointmentId)).move).toMatchObject({
    status: "DECLINED",
    openForAppointmentId: null,
  });
});

describe("what the other side reads", () => {
  const body = NOVU_WORKFLOW_TEMPLATES.find(
    (t) => t.workflowId === "appointment-rescheduled",
  )!.inApp.body;
  const bells = async (b: PaidSession) =>
    Promise.all(
      (
        await prisma.notificationOutbox.findMany({
          where: {
            workflowId: "appointment-rescheduled",
            recipients: { hasSome: [b.learner.userId, b.host.userId] },
          },
          orderBy: { createdAt: "asc" },
          select: { payload: true, recipients: true },
        })
      ).map(async (row) => ({
        to: row.recipients,
        text: String(
          await new Liquid().parseAndRender(body, { payload: row.payload }),
        ),
        payload: row.payload as Record<string, unknown>,
      })),
    );

  it("a request without a time says the session stays on, and an older payload still reads", async () => {
    const b = await seedPaidSession("consultation", OLD());
    await askToMove("learner", b);

    const [asked] = await bells(b);
    expect(asked!.to).toEqual([b.host.userId]);
    expect(asked!.text).toMatch(
      /A new time was asked for .* It stays on .* until a new time is set\./,
    );
    const { keepsTime: _, ...older } = asked!.payload;
    expect(
      await new Liquid().parseAndRender(body, { payload: older }),
    ).toContain("was released. The expert sets the new time next.");
    const email = await prisma.emailOutbox.findFirstOrThrow({
      where: {
        emailType: "APPOINTMENT_RESCHEDULED",
        deliveryUserId: b.host.userId,
      },
      select: { subject: true, htmlBody: true },
    });
    expect(email.subject).toBe("New time asked for your consultation");
    expect(email.htmlBody).toContain("until a new time is set");
  });

  it("an accepted move tells both sides the old and the new time", async () => {
    const b = await seedPaidSession("consultation", OLD());
    await askToMove("expert", b, { to: NEW() });
    await answerMove("learner", b, "accept");

    const moved = (await bells(b)).filter((n) => n.payload.outcome === "MOVED");
    expect(moved.flatMap((n) => n.to).sort()).toEqual(
      [b.host.userId, b.learner.userId].sort(),
    );
    expect(moved[0]!.payload).toMatchObject({
      oldDateTimeIso: b.startsAt.toISOString(),
      newDateTimeIso: NEW().toISOString(),
    });
  });
});

it("support's request keeps the session on and ends with nothing changed", async () => {
  const b = await seedPaidSession("consultation", OLD());
  expect((await staffAsks(b)).status).toBe(200);
  expect((await movedState(b.appointmentId)).sessions).toEqual(booked(b));

  await lapse(b.appointmentId);
  await expireRescheduleProposals({ maxPerRun: 25 });
  const after = await movedState(b.appointmentId);
  expect(after.sessions).toEqual(booked(b));
  expect(after.move!.status).toBe("EXPIRED");
});

/** The writes of an ending, held open on a connection that took no booking lock. */
const ends =
  (b: PaidSession, to: "WITHDRAWN" | "EXPIRED") => async (tx: Tx) => {
    const request = await tx.rescheduleRequest.findUniqueOrThrow({
      where: { openForAppointmentId: b.appointmentId },
      select: {
        id: true,
        appointmentId: true,
        createdAt: true,
        originStatus: true,
        releasedOccurrenceIds: true,
        appointment: { select: { consultationId: true, mentorshipId: true } },
      },
    });
    await transitionRescheduleRequest(tx, { where: { id: request.id }, to });
    await restoreRescheduledBooking(tx, request, {
      actorUserId: null,
      reason: "the other connection",
      op: "test",
    });
  };

/** The other ending commits while `act` waits on it. */
async function whileEnding<T>(
  b: PaidSession,
  to: "WITHDRAWN" | "EXPIRED",
  act: () => Promise<T>,
): Promise<T> {
  const other = await holdOpen(ends(b, to));
  const acting = act();
  await waitOrAnswered(1, acting);
  await other.release();
  return acting;
}

describe.each(["consultation", "mentorship"] as const)(
  "a %s with an open move",
  (kind) => {
    it("the expert's new time loses to a withdrawal that commits first", async () => {
      const b = await seedPaidSession(kind, OLD());
      await askToMove("learner", b);

      const placed = await whileEnding(b, "WITHDRAWN", () =>
        placeTime(b, NEW()),
      );

      expect(placed).toMatchObject({
        success: false,
        errorCode: "RESCHEDULE_NO_LONGER_OPEN",
      });
      const after = await movedState(b.appointmentId);
      expect(after.sessions).toMatchObject([
        { id: b.occurrenceId, startsAt: b.startsAt, isTentative: false },
      ]);
      expect(after.move!.status).toBe("WITHDRAWN");
    });

    it("the learner's yes loses to an expiry that commits first", async () => {
      const b = await seedPaidSession(kind, OLD());
      await askToMove("expert", b, { to: NEW() });

      const answered = await whileEnding(b, "EXPIRED", () =>
        answerMove("learner", b, "accept"),
      );

      expect(answered).toMatchObject({
        status: 409,
        code: "RESCHEDULE_NO_LONGER_OPEN",
      });
      const after = await movedState(b.appointmentId);
      expect(after.sessions).toMatchObject([
        { id: b.occurrenceId, startsAt: b.startsAt, isTentative: false },
      ]);
    });

    it.each(["yes and no", "yes and a withdrawal", "yes twice"] as const)(
      "%s at once: one counts, and the booking has one time",
      async (pair) => {
        const b = await seedPaidSession(kind, OLD());
        await askToMove("expert", b, { to: NEW() });

        const yes = answerMove("learner", b, "accept");
        const other =
          pair === "yes and no"
            ? answerMove("learner", b, "decline")
            : pair === "yes twice"
              ? answerMove("learner", b, "accept")
              : withdrawMove("expert", b);
        const answers = await Promise.all([yes, other]);

        // Each acted as themselves: the one that lost was late, never refused as a stranger.
        expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
        const after = await movedState(b.appointmentId);
        expect(after.sessions).toHaveLength(1);
        expect(after.sessions[0]).toMatchObject({
          completionStatus: "SCHEDULED",
          isTentative: false,
          startsAt: after.move!.status === "ACCEPTED" ? NEW() : b.startsAt,
        });
        expect(after.move!.openForAppointmentId).toBeNull();
      },
    );
  },
);

describe("an ending whose notices cannot be saved", () => {
  const unchanged = async (b: PaidSession) => {
    const after = await movedState(b.appointmentId);
    expect(after.move).toMatchObject({ status: "PENDING_REVIEW" });
    expect(after.sessions).toMatchObject([
      { id: b.occurrenceId, startsAt: b.startsAt },
    ]);
    const bells = await prisma.notificationOutbox.findMany({
      where: {
        workflowId: "appointment-rescheduled",
        recipients: { has: b.learner.userId },
      },
      select: { payload: true },
    });
    expect(bells.map((n) => n.payload)).toEqual([
      expect.objectContaining({ outcome: "PROPOSED" }),
    ]);
  };

  it("leaves a declined, withdrawn or lapsed move open until it can tell both sides", async () => {
    const b = await seedPaidSession("consultation", OLD());
    await askToMove("expert", b, { to: NEW() });
    stageFault.emailType = "APPOINTMENT_RESCHEDULED";

    expect((await answerMove("learner", b, "decline")).status).toBe(500);
    await unchanged(b);
    expect((await withdrawMove("expert", b)).status).toBe(500);
    await unchanged(b);
    await lapse(b.appointmentId);
    const failed = await expireRescheduleProposals({ maxPerRun: 25 });
    expect(failed.errors).toHaveLength(1);
    await unchanged(b);

    stageFault.emailType = null;
    await expireRescheduleProposals({ maxPerRun: 25 });
    const told = await prisma.emailOutbox.findMany({
      where: {
        emailType: "APPOINTMENT_RESCHEDULED",
        entityRef: `appointment:${b.appointmentId}`,
      },
      select: { deliveryUserId: true, subject: true },
    });
    const lapseMail = told.filter((m) => m.subject.includes("keeps its"));
    expect(lapseMail.map((m) => m.deliveryUserId).sort()).toEqual(
      [b.host.userId, b.learner.userId].sort(),
    );
  });
});
