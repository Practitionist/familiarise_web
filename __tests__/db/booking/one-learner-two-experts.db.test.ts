/**
 * One learner, two experts, one time: the learner's hold with the first expert
 * has lapsed, so its time reads as free, and a second writer books them with
 * another expert while the first one's booking is being confirmed (a capture,
 * or a late approval). No constraint is keyed on the learner, so their own
 * time try-locks decide. Each pair runs both ways round, the first writer
 * parked inside its transaction after its conflict check:
 * exactly one session stands, and a payment that lost is refunded in full.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-request-doors";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  gate,
  HOUR_MS,
  seedDualRole,
  seedHost,
  seedLearner,
  seedOneToOne,
  seedPaidMentorship,
  type SeededHost,
  type SeededLearner,
} from "./harness";
import {
  consultationCheckout,
  halfHourStarts,
  publishEveryHour,
  publishOnly,
  seedBuyer,
  seedConsultationPlan,
  seedRequest,
} from "./harness-host";
import { sessionUser } from "./harness-edges";
import { seedWebinar } from "./harness-seats";

type Gate = ReturnType<typeof gate>;
const gates = vi.hoisted(() => ({
  heldRead: null as Gate | null,
  capture: null as Gate | null,
  captureStart: null as Gate | null,
  allocator: null as Gate | null,
  checkout: null as Gate | null,
  trial: null as Gate | null,
  approval: null as Gate | null,
  extra: null as Gate | null,
}));
type GateName = keyof typeof gates;
/** The first caller to reach an armed point waits there, once. */
const pass = vi.hoisted(() => async (name: string) => {
  const slots = gates as Record<string, Gate | null>;
  const armed = slots[name];
  if (!armed) return;
  slots[name] = null;
  await armed.park();
});

vi.mock("../../../lib/payments/index", async () => ({
  ...(
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
  createRefund: async ({ amount }: { amount: number }) => ({
    refundId: `rfnd_${globalThis.crypto.randomUUID()}`,
    amount,
    currency: "INR",
    status: "SUCCEEDED",
  }),
}));
vi.mock("../../../lib/booking/held-times", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/held-times")
  >("../../../lib/booking/held-times");
  return {
    ...actual,
    readHeldTimes: async (...args: Parameters<typeof actual.readHeldTimes>) => {
      const held = await actual.readHeldTimes(...args);
      await pass("heldRead");
      return held;
    },
  };
});
vi.mock("../../../lib/payments/webhooks/capture-lock", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/webhooks/capture-lock")
  >("../../../lib/payments/webhooks/capture-lock");
  return {
    ...actual,
    takeCaptureLock: async (
      ...args: Parameters<typeof actual.takeCaptureLock>
    ) => {
      await actual.takeCaptureLock(...args);
      await pass("captureStart");
    },
  };
});
vi.mock("../../../lib/referrals/capture", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/referrals/capture")
  >("../../../lib/referrals/capture");
  return {
    ...actual,
    recordReferralCaptureInSavepoint: async (
      ...args: Parameters<typeof actual.recordReferralCaptureInSavepoint>
    ) => {
      await actual.recordReferralCaptureInSavepoint(...args);
      await pass("capture");
    },
  };
});
vi.mock("../../../lib/booking/allocation/collaborators", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/allocation/collaborators")
  >("../../../lib/booking/allocation/collaborators");
  return {
    ...actual,
    assertCollaboratorsFree: async (
      ...args: Parameters<typeof actual.assertCollaboratorsFree>
    ) => {
      await actual.assertCollaboratorsFree(...args);
      await pass("allocator");
    },
  };
});
vi.mock("../../../lib/payments/checkout/commit/payment-row", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/commit/payment-row")
  >("../../../lib/payments/checkout/commit/payment-row");
  return {
    ...actual,
    writeCheckoutPayment: async (
      ...args: Parameters<typeof actual.writeCheckoutPayment>
    ) => {
      const row = await actual.writeCheckoutPayment(...args);
      await pass("checkout");
      return row;
    },
  };
});
vi.mock("../../../lib/trials/schedule-notices", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/trials/schedule-notices")
  >("../../../lib/trials/schedule-notices");
  return {
    ...actual,
    stageTrialScheduledNotices: async (
      ...args: Parameters<typeof actual.stageTrialScheduledNotices>
    ) => {
      const staged = await actual.stageTrialScheduledNotices(...args);
      await pass("trial");
      return staged;
    },
  };
});
vi.mock("../../../lib/payments/checkout/booked-notice", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/booked-notice")
  >("../../../lib/payments/checkout/booked-notice");
  return {
    ...actual,
    stageApprovedRequestNoticeTx: async (
      ...args: Parameters<typeof actual.stageApprovedRequestNoticeTx>
    ) => {
      const staged = await actual.stageApprovedRequestNoticeTx(...args);
      await pass("approval");
      return staged;
    },
  };
});
vi.mock("../../../lib/booking/extra-session-seats", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/extra-session-seats")
  >("../../../lib/booking/extra-session-seats");
  return {
    ...actual,
    syncExtraSeats: async (
      ...args: Parameters<typeof actual.syncExtraSeats>
    ) => {
      const synced = await actual.syncExtraSeats(...args);
      await pass("extra");
      return synced;
    },
  };
});
vi.mock("../../../lib/booking/mentorship-started", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/mentorship-started")
  >("../../../lib/booking/mentorship-started");
  return {
    ...actual,
    stageMentorshipStartedTx: async (
      ...args: Parameters<typeof actual.stageMentorshipStartedTx>
    ) => {
      const staged = await actual.stageMentorshipStartedTx(...args);
      await pass("approval");
      return staged;
    },
  };
});

import { allocate } from "../../../lib/booking/allocation";
import { addExtraSession } from "../../../lib/booking/extra-session-doors";
import { readExtraParent } from "../../../lib/booking/extra-session-parent";
import { acceptProposal } from "../../../lib/booking/reschedule-respond";
import { SEAT_CLASH_CONFIRMED_REASON } from "../../../lib/booking/seat-clash";
import { handleCheckout } from "../../../lib/payments/checkout";
import { isCaptureDeferred } from "../../../lib/payments/webhooks/capture-time";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { withAppointmentLock } from "../../../utils/appointmentlock";
import { PATCH as patchConsultation } from "../../../app/api/bookings/consultations/[consultationId]/route";
import { PATCH as patchMentorship } from "../../../app/api/bookings/mentorships/[mentorshipId]/route";
import { POST as requestTrial } from "../../../app/api/trials/route";

/** One writer ready to book the learner: where it parks, and its run. `booked` is what it answered. */
interface Writer {
  at: GateName;
  run: () => Promise<{ booked: boolean; answer: unknown }>;
}
type SeedWriter = (learner: SeededLearner, startsAt: Date) => Promise<Writer>;

const window = (startsAt: Date) => ({
  startsAt,
  endsAt: new Date(startsAt.getTime() + HOUR_MS),
});

async function publishedHost() {
  const host = await seedHost();
  await publishEveryHour(host);
  return host;
}

const actAsHost = (host: SeededHost) => {
  sessionUser.current = {
    id: host.userId,
    role: "EXPERT",
    expertProfileId: host.expertProfileId,
    learnerProfileId: null,
    name: "Host",
  };
};

/** A free request to `host`, so placing it confirms it at once. */
async function freeRequest(host: SeededHost, learner: SeededLearner) {
  const request = await seedRequest(host, learner);
  await prisma.consultationPlan.update({
    where: { id: request.planId },
    data: { pricePaise: BigInt(0) },
  });
  return request;
}

const allocated = async (running: ReturnType<typeof allocate>) => {
  const answer = await running;
  return { booked: answer.success, answer };
};

const manual: SeedWriter = async (learner, startsAt) => {
  const { consultationId } = await freeRequest(await publishedHost(), learner);
  return {
    at: "allocator",
    run: () =>
      allocated(
        allocate({
          eventType: "consultation",
          eventId: consultationId,
          mode: "manual",
          slots: halfHourStarts(startsAt),
        }),
      ),
  };
};

const auto: SeedWriter = async (learner, startsAt) => {
  const host = await seedHost();
  await publishOnly(host, window(startsAt));
  const { consultationId } = await freeRequest(host, learner);
  return {
    at: "allocator",
    run: () =>
      allocated(
        allocate({
          eventType: "consultation",
          eventId: consultationId,
          mode: "auto",
        }),
      ),
  };
};

const freeCheckout: SeedWriter = async (learner, startsAt) => {
  const plan = await seedConsultationPlan(await publishedHost(), "Free call");
  await prisma.consultationPlan.update({
    where: { id: plan.id },
    data: { pricePaise: BigInt(0) },
  });
  return {
    at: "checkout",
    run: () =>
      handleCheckout(
        consultationCheckout(plan.id, startsAt, `free-${randomUUID()}`),
        learner.userId,
      ).then(
        (answer) => ({ booked: true, answer }),
        (error: unknown) => ({ booked: false, answer: String(error) }),
      ),
  };
};

const freeTrial: SeedWriter = async (learner, startsAt) => {
  const host = await publishedHost();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Free trial plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(0),
    },
  });
  return {
    at: "trial",
    run: async () => {
      sessionUser.current = {
        id: learner.userId,
        role: "LEARNER",
        learnerProfileId: learner.learnerProfileId,
        expertProfileId: null,
        name: "Buyer",
      };
      const res = await requestTrial(
        new NextRequest("http://localhost/api/trials", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            learnerProfileId: learner.learnerProfileId,
            expertProfileId: host.expertProfileId,
            mentorshipPlanId: plan.id,
            slot: {
              startsAt: startsAt.toISOString(),
              endsAt: new Date(startsAt.getTime() + HOUR_MS / 2).toISOString(),
            },
          }),
        }),
      );
      return { booked: res.status === 201, answer: await res.json() };
    },
  };
};

/** The learner's paid session with another expert, whose move to `startsAt` that expert accepts. */
const rescheduleAccept: SeedWriter = async (learner, startsAt) => {
  const host = await publishedHost();
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    window(new Date(startsAt.getTime() + 5 * HOUR_MS)),
    {
      status: "APPROVED",
      isTentative: true,
      completionStatus: "RESCHEDULED",
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  const proposal = await prisma.rescheduleRequest.create({
    data: {
      appointmentId: booking.appointmentId,
      initiatorRole: "LEARNER",
      initiatedById: learner.userId,
      releasedOccurrenceIds: [booking.occurrenceId],
      originStatus: "APPROVED",
      expiresAt: new Date(Date.now() + 24 * HOUR_MS),
      openForAppointmentId: booking.appointmentId,
      proposedTimes: {
        create: halfHourStarts(startsAt).map((iso) => ({
          startsAt: new Date(iso),
          endsAt: new Date(new Date(iso).getTime() + HOUR_MS / 2),
          proposedById: learner.userId,
        })),
      },
    },
  });
  return {
    at: "allocator",
    run: async () => {
      const answer = await withAppointmentLock(booking.appointmentId, (lock) =>
        acceptProposal({
          rescheduleRequestId: proposal.id,
          eventType: "consultation",
          eventId: booking.consultationId ?? "",
          resolvedById: host.userId,
          heldAppointmentLock: lock,
        }),
      );
      return { booked: answer.done, answer };
    },
  };
};

/** A free request whose unanswered hold at `startsAt` has run out, approved late or placed as asked. */
const lapsedRequest =
  (
    kind: "consultation" | "mentorship",
    door: "approve" | "requested",
  ): SeedWriter =>
  async (learner, startsAt) => {
    const host = await publishedHost();
    const booking = await seedOneToOne(kind, host, learner, window(startsAt), {
      status: "PENDING",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
    });
    const requestedAt = new Date(Date.now() - 60 * 24 * HOUR_MS);
    const id = booking.consultationId ?? booking.mentorshipId ?? "";
    if (kind === "consultation") {
      await prisma.consultation.update({
        where: { id },
        data: { requestedAt },
      });
      await prisma.consultationPlan.update({
        where: { id: booking.planId },
        data: { pricePaise: BigInt(0) },
      });
    } else {
      await prisma.mentorship.update({ where: { id }, data: { requestedAt } });
      await prisma.mentorshipPlan.update({
        where: { id: booking.planId },
        data: { pricePaise: BigInt(0) },
      });
    }
    if (door === "requested") {
      return {
        at: "allocator",
        run: () =>
          allocated(
            allocate({ eventType: kind, eventId: id, mode: "requested" }),
          ),
      };
    }
    return {
      at: "approval",
      run: async () => {
        actAsHost(host);
        const request = new NextRequest(`http://localhost/api/bookings/${id}`, {
          method: "PATCH",
          body: JSON.stringify({ status: "APPROVED" }),
          headers: { "Content-Type": "application/json" },
        });
        const res =
          kind === "consultation"
            ? await patchConsultation(request, {
                params: Promise.resolve({ consultationId: id }),
              })
            : await patchMentorship(request, {
                params: Promise.resolve({ mentorshipId: id }),
              });
        return { booked: res.status === 200, answer: await res.json() };
      },
    };
  };

/** The learner's card hold with one expert, a minute past its half hour, and the capture that lands for it. */
async function lapsedHold(learner: SeededLearner, startsAt: Date) {
  const host = await seedHost();
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    window(startsAt),
    {
      status: "PENDING",
      bookingSource: "DIRECT_CHECKOUT",
      isTentative: true,
      payment: { status: "PENDING", expiresAt: new Date(Date.now() - 60_000) },
    },
  );
  const payment = booking.payment!;
  const capture = () =>
    handlePaymentSuccess(
      payment.paymentIntent,
      booking.captureMetadata,
      Number(payment.amountPaise),
      `pay_${payment.id}`,
    );
  return { host, booking, payment, capture };
}

const captured =
  (hold: Awaited<ReturnType<typeof lapsedHold>>): Writer["run"] =>
  async () => {
    const answer = await hold.capture().catch((error: unknown) => {
      // Not decided yet: every door answers pending and a later pass decides it.
      if (isCaptureDeferred(error)) return "deferred";
      throw error;
    });
    return { booked: answer === "confirmed", answer };
  };

/** Confirmed live sessions of this learner over [startsAt, startsAt + 1h), group seats left out. */
const confirmedAt = (learner: SeededLearner, startsAt: Date) =>
  prisma.appointmentOccurrence.count({
    where: {
      isTentative: false,
      deletedAt: null,
      completionStatus: "SCHEDULED",
      startsAt: { lt: window(startsAt).endsAt },
      endsAt: { gt: startsAt },
      appointment: {
        appointmentType: { in: ["CONSULTATION", "MENTORSHIP", "TRIAL"] },
        participants: { some: { userId: learner.userId, role: "LEARNER" } },
      },
    },
  });

/** `first` parks inside its transaction, `second` runs to its end, then `first` finishes. */
async function race(first: Writer, second: Writer) {
  const paused = gate();
  gates[first.at] = paused;
  const running = first.run();
  const finished = running.catch(() => undefined);
  try {
    await Promise.race([
      paused.arrived,
      running.then((answer) => {
        throw new Error(`finished before parking: ${JSON.stringify(answer)}`);
      }),
    ]);
    const answer = await second.run();
    paused.open();
    return [await running, answer] as const;
  } finally {
    gates[first.at] = null;
    paused.open();
    await finished;
  }
}

/** What the gateway has given back on one payment. */
async function refundedPaise(paymentId: string) {
  const { _sum } = await prisma.refund.aggregate({
    where: { paymentId, status: "SUCCEEDED" },
    _sum: { amountPaise: true },
  });
  return Number(_sum.amountPaise ?? 0);
}

/** The payment after its capture is decided: refunded in full when its booking lost, and only then. */
async function expectMoneySettled(
  hold: Awaited<ReturnType<typeof lapsedHold>>,
  otherBooked: boolean,
) {
  const payment = await prisma.payment.findUniqueOrThrow({
    where: { id: hold.payment.id },
    select: { paymentStatus: true, amountPaise: true },
  });
  const session = await prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: hold.booking.occurrenceId },
    select: { isTentative: true, deletedAt: true },
  });
  expect(payment.paymentStatus).toBe("SUCCEEDED");
  expect(await refundedPaise(hold.payment.id)).toBe(
    otherBooked ? Number(payment.amountPaise) : 0,
  );
  if (otherBooked) {
    expect(session.isTentative).toBe(true);
    expect(session.deletedAt).not.toBeNull();
  } else {
    expect(session).toEqual({ isTentative: false, deletedAt: null });
  }
}

const OTHER_WRITERS: ReadonlyArray<[string, SeedWriter]> = [
  ["the allocator placing by hand", manual],
  ["the allocator placing automatically", auto],
  [
    "the allocator placing an old request as asked",
    lapsedRequest("consultation", "requested"),
  ],
  ["a reschedule accepted", rescheduleAccept],
  ["a checkout that needs no gateway", freeCheckout],
  ["a free trial", freeTrial],
  [
    "a consultation request approved late",
    lapsedRequest("consultation", "approve"),
  ],
  [
    "a mentorship request approved late",
    lapsedRequest("mentorship", "approve"),
  ],
];

describe.each(OTHER_WRITERS)("a late capture and %s", (_name, seedWriter) => {
  it.each([
    "the capture first",
    "the capture second",
    "the capture just begun",
  ])(
    "%s: one session, and the money follows it",
    async (order) => {
      const learner = await seedBuyer();
      const startsAt = futureAt(6, 10);
      const hold = await lapsedHold(learner, startsAt);
      const other = await seedWriter(learner, startsAt);
      const run = captured(hold);

      const [, otherAnswer] =
        order === "the capture second"
          ? [...(await race(other, { at: "capture", run }))].reverse()
          : await race(
              {
                at: order === "the capture first" ? "capture" : "captureStart",
                run,
              },
              other,
            );
      // A deferred capture is met again by the next door.
      if ((await paymentStatus(hold)) === "PENDING") await hold.capture();

      expect(await confirmedAt(learner, startsAt)).toBe(1);
      await expectMoneySettled(hold, otherAnswer.booked);
    },
    45_000,
  );
});

const paymentStatus = async (hold: Awaited<ReturnType<typeof lapsedHold>>) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: hold.payment.id },
      select: { paymentStatus: true },
    })
  ).paymentStatus;

describe.each([
  ["consultation", lapsedRequest("consultation", "approve")],
  ["mentorship", lapsedRequest("mentorship", "approve")],
] as const)("a %s request approved late", (_kind, seedApproval) => {
  it.each(OTHER_WRITERS.slice(0, 6))(
    "and %s, either first: one session",
    async (_name, seedWriter) => {
      for (const approvalFirst of [true, false]) {
        const learner = await seedBuyer();
        const startsAt = futureAt(6, 10);
        const approval = await seedApproval(learner, startsAt);
        const other = await seedWriter(learner, startsAt);

        const answers = approvalFirst
          ? await race(approval, other)
          : await race(other, approval);

        expect(await confirmedAt(learner, startsAt)).toBe(1);
        expect(answers.filter((a) => a.booked)).toHaveLength(1);
      }
    },
    60_000,
  );
});

it("a hold moved after the capture read its time is not confirmed on the wrong locks: the next door confirms it", async () => {
  const learner = await seedBuyer();
  const startsAt = futureAt(6, 10);
  const movedTo = futureAt(6, 15);
  const hold = await lapsedHold(learner, startsAt);

  const [first] = await race(
    { at: "heldRead", run: captured(hold) },
    {
      at: "heldRead",
      run: async () => {
        const answer = await prisma.appointmentOccurrence.update({
          where: { id: hold.booking.occurrenceId },
          data: window(movedTo),
        });
        return { booked: true, answer };
      },
    },
  );

  expect(first.answer).toBe("deferred");
  expect(await paymentStatus(hold)).toBe("PENDING");
  expect(await hold.capture()).toBe("confirmed");
  expect(await confirmedAt(learner, movedTo)).toBe(1);
}, 45_000);

it("two late captures for one learner: one session, the other refunded", async () => {
  const learner = await seedBuyer();
  const startsAt = futureAt(6, 10);
  const one = await lapsedHold(learner, startsAt);
  const two = await lapsedHold(learner, startsAt);

  await race(
    { at: "capture", run: captured(one) },
    { at: "capture", run: captured(two) },
  );
  for (const hold of [one, two]) {
    if ((await paymentStatus(hold)) === "PENDING") await hold.capture();
  }

  expect(await confirmedAt(learner, startsAt)).toBe(1);
  const returned = [
    await refundedPaise(one.payment.id),
    await refundedPaise(two.payment.id),
  ];
  expect(returned.sort((a, b) => a - b)).toEqual([
    0,
    Number(one.payment.amountPaise),
  ]);
}, 45_000);

it("a webinar seat captured while a 1:1 is placed over it: both stand, a group seat may clash", async () => {
  const learner = await seedBuyer();
  const startsAt = futureAt(6, 10);
  const webinar = await seedWebinar({ capacity: 5, startsAt });
  const price = BigInt(50_000);
  const payment = await prisma.payment.create({
    data: {
      amountPaise: price,
      originalAmountPaise: price,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId: learner.userId,
      appointmentId: webinar.appointmentId,
      isMockPayment: true,
      expiresAt: new Date(Date.now() - 60_000),
      legs: { create: [{ source: "CARD", amountPaise: price }] },
    },
  });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: learner.userId,
      role: "LEARNER",
      status: "HELD",
      paymentId: payment.id,
    },
  });
  const seat: Writer = {
    at: "capture",
    run: async () => {
      const answer = await handlePaymentSuccess(
        payment.paymentIntent,
        { appointmentType: "WEBINAR", userId: learner.userId },
        Number(price),
        `pay_${payment.id}`,
      );
      return { booked: answer === "confirmed", answer };
    },
  };

  const [placed, seated] = await race(await manual(learner, startsAt), seat);

  expect(placed.booked).toBe(true);
  expect(seated.booked).toBe(true);
  expect(
    await prisma.appointmentParticipant.count({
      where: {
        appointmentId: webinar.appointmentId,
        userId: learner.userId,
        status: "CONFIRMED",
      },
    }),
  ).toBe(1);
}, 45_000);

/** A confirmed session its host is known by only through the session row and the plan: no participant row is theirs. */
const HOSTED: ReadonlyArray<
  [string, (host: SeededHost, startsAt: Date) => Promise<void>]
> = [
  [
    "an extra session of a mentorship",
    async (host, startsAt) => {
      const sold = await seedOneToOne(
        "mentorship",
        host,
        await seedLearner(),
        window(new Date(startsAt.getTime() - 24 * HOUR_MS)),
        { status: "APPROVED", isTentative: false },
      );
      await prisma.appointment.create({
        data: {
          appointmentType: "EXTRA_SESSION",
          extraOfAppointmentId: sold.appointmentId,
          occurrences: {
            create: {
              ordinal: 1,
              ...window(startsAt),
              isTentative: false,
              expertProfileId: host.expertProfileId,
            },
          },
        },
      });
    },
  ],
  [
    "a webinar",
    async (host, startsAt) => {
      const plan = await prisma.webinarPlan.create({
        data: {
          title: "Hosted webinar",
          pricePaise: BigInt(50_000),
          maxParticipants: 5,
          expertProfileId: host.expertProfileId,
        },
      });
      await prisma.appointment.create({
        data: {
          appointmentType: "WEBINAR",
          webinar: {
            create: { webinarPlanId: plan.id, status: "SCHEDULED" },
          },
          occurrences: {
            create: {
              ordinal: 1,
              ...window(startsAt),
              isTentative: false,
              expertProfileId: host.expertProfileId,
            },
          },
        },
      });
    },
  ],
  [
    "a class",
    async (host, startsAt) => {
      const plan = await prisma.classPlan.create({
        data: {
          title: "Hosted class",
          pricePaise: BigInt(50_000),
          maxParticipants: 5,
          expertProfileId: host.expertProfileId,
          durationInMonths: 1,
          sessionsPerWeek: 1,
          totalSessions: 1,
          sessionDurationInHours: 1,
        },
      });
      await prisma.appointment.create({
        data: {
          appointmentType: "CLASS",
          class: { create: { classPlanId: plan.id, status: "SCHEDULED" } },
          occurrences: {
            create: {
              ordinal: 1,
              ...window(startsAt),
              isTentative: false,
              expertProfileId: host.expertProfileId,
            },
          },
        },
      });
    },
  ],
];

it.each(HOSTED)(
  "an expert who buys is refunded in full when they host %s at that time",
  async (_name, host) => {
    const buyer = await seedDualRole();
    const startsAt = futureAt(6, 10);
    const hold = await lapsedHold(buyer, startsAt);
    await host(buyer, startsAt);

    await hold.capture();

    expect(await confirmedAt(buyer, startsAt)).toBe(0);
    await expectMoneySettled(hold, true);
  },
  45_000,
);

it("the booking's own expert hosting an extra session then: refunded in full, and told as a double booking", async () => {
  const learner = await seedBuyer();
  const startsAt = futureAt(6, 10);
  const hold = await lapsedHold(learner, startsAt);
  await HOSTED[0][1](hold.host, startsAt);

  expect(await hold.capture()).toBe("confirmed");

  await expectMoneySettled(hold, true);
  const { description } = await prisma.payment.findUniqueOrThrow({
    where: { id: hold.payment.id },
    select: { description: true },
  });
  expect(description).toContain("double-booking blocked");
}, 45_000);

it("an expert who buys over a webinar they only attend, and said so, keeps both", async () => {
  const buyer = await seedDualRole();
  const startsAt = futureAt(6, 10);
  const webinar = await seedWebinar({ capacity: 5, startsAt });
  await prisma.appointmentParticipant.create({
    data: {
      appointmentId: webinar.appointmentId,
      userId: buyer.userId,
      role: "LEARNER",
      status: "CONFIRMED",
    },
  });
  const hold = await lapsedHold(buyer, startsAt);
  await prisma.bookingStatusHistory.create({
    data: {
      entity: "CONSULTATION",
      fromStatus: "CREATED",
      entityId: hold.booking.consultationId!,
      toStatus: "PENDING",
      appointmentId: hold.booking.appointmentId,
      reason: SEAT_CLASH_CONFIRMED_REASON,
    },
  });

  expect(await hold.capture()).toBe("confirmed");

  expect(await confirmedAt(buyer, startsAt)).toBe(1);
  await expectMoneySettled(hold, false);
}, 45_000);

it("a session confirmed for the same expert after the capture's snapshot: the database refuses, the hold ends and the money goes back", async () => {
  const startsAt = futureAt(6, 10);
  const hold = await lapsedHold(await seedBuyer(), startsAt);
  const { host } = hold;

  // A Read Committed writer that commits between the capture's snapshot and its own time lock.
  await race(
    { at: "captureStart", run: captured(hold) },
    {
      at: "allocator",
      run: async () => ({
        booked: true,
        answer: await seedOneToOne(
          "consultation",
          host,
          await seedBuyer(),
          window(startsAt),
          { status: "APPROVED", isTentative: false },
        ),
      }),
    },
  );

  await expectMoneySettled(hold, true);
  const { description } = await prisma.payment.findUniqueOrThrow({
    where: { id: hold.payment.id },
    select: { description: true },
  });
  expect(description).toBe(
    "Auto-refunded: capture overlapped a confirmed booking (occurrence_no_confirmed_overlap). Booking NOT confirmed.",
  );
}, 45_000);

describe("an extra session of a mentorship whose learner is an expert too", () => {
  /** The mentorship's host adding an extra at `startsAt` for that learner. */
  async function extraFor(
    learner: SeededLearner,
    startsAt: Date,
  ): Promise<Writer> {
    const host = await publishedHost();
    const plan = await seedPaidMentorship(host, learner, new Date());
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { status: "APPROVED" },
    });
    const parent = await readExtraParent(plan.appointmentId);
    if (!parent) throw new Error("no mentorship seeded");
    return {
      at: "extra",
      run: () =>
        addExtraSession({
          parent,
          startsAt,
          minutes: 60,
          actorUserId: host.userId,
        }).then(
          (answer) => ({ booked: true, answer }),
          (error: unknown) => ({ booked: false, answer: String(error) }),
        ),
    };
  }

  /** Sessions this expert is in over [startsAt, startsAt + 1h), as host or as the extra's learner. */
  const liveFor = (person: SeededHost, startsAt: Date) =>
    prisma.appointmentOccurrence.count({
      where: {
        isTentative: false,
        deletedAt: null,
        startsAt: { lt: window(startsAt).endsAt },
        endsAt: { gt: startsAt },
        OR: [
          { expertProfileId: person.expertProfileId },
          {
            appointment: { participants: { some: { userId: person.userId } } },
          },
        ],
      },
    });

  it.each(["the extra first", "their own hosting first"])(
    "%s: one of the two stands",
    async (order) => {
      const learner = await seedDualRole();
      await publishEveryHour(learner);
      const startsAt = futureAt(6, 10);
      const extra = await extraFor(learner, startsAt);
      const { consultationId } = await freeRequest(learner, await seedBuyer());
      const hosting: Writer = {
        at: "allocator",
        run: () =>
          allocated(
            allocate({
              eventType: "consultation",
              eventId: consultationId,
              mode: "manual",
              slots: halfHourStarts(startsAt),
            }),
          ),
      };

      const answers =
        order === "the extra first"
          ? await race(extra, hosting)
          : await race(hosting, extra);

      expect(answers.filter((a) => a.booked)).toHaveLength(1);
      expect(await liveFor(learner, startsAt)).toBe(1);
    },
    45_000,
  );

  it("is refused at a time they already host", async () => {
    const learner = await seedDualRole();
    const startsAt = futureAt(6, 10);
    await HOSTED[0][1](learner, startsAt);

    const { booked, answer } = await (await extraFor(learner, startsAt)).run();

    expect(booked).toBe(false);
    expect(answer).toContain("Your learner already has another booking");
  });
});
