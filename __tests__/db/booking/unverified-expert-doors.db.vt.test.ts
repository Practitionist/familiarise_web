/**
 * An expert who is not verified takes no new booking or payment: the free and
 * paid trial, the 1:1 request, the approval pay-link and checkout's in-lock
 * re-read each refuse with EXPERT_NOT_VERIFIED and write nothing, while a
 * verified expert's still go through and a rejected expert's paid booking stays.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
import "./harness-request-doors.vt";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import type { ExpertVerificationStatus } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  seedConsultee,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
} from "./harness-host";
import { sessionUser } from "./harness-edges.vt";

const mockGateway = vi.hoisted(() => ({
  createPaymentIntent: vi.fn(async () => {
    await mockRejectIfAt("mint-gateway");
    const id = `order_${randomUUID()}`;
    return { id, client_secret: id };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  ...mockGateway,
}));
/** Set to a host's profile id to reject that expert between pricing and the lock. */
/** Where a test rejects the expert from another connection, mid-way through a sale. */
const mockReject = {
  at: null as
    | null
    | "pricing"
    | "locked-read"
    | "request-lock"
    | "mint-pricing"
    | "mint-gateway",
  profileId: null as string | null,
};
async function mockRejectIfAt(point: (typeof mockReject)["at"]) {
  if (mockReject.at !== point || !mockReject.profileId) return;
  await prisma.expertProfile.update({
    where: { id: mockReject.profileId },
    data: { verificationStatus: "REJECTED" },
  });
}
vi.mock("../../../lib/payments/checkout/pricing", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/pricing")
  >("../../../lib/payments/checkout/pricing");
  return {
    ...actual,
    calculateAmountAndValidate: async (
      ...args: Parameters<typeof actual.calculateAmountAndValidate>
    ) => {
      const priced = await actual.calculateAmountAndValidate(...args);
      await mockRejectIfAt("pricing");
      return priced;
    },
  };
});
vi.mock("../../../lib/payments/checkout/revalidate", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/checkout/revalidate")
  >("../../../lib/payments/checkout/revalidate");
  return {
    ...actual,
    revalidateInsideLock: async (
      ...args: Parameters<typeof actual.revalidateInsideLock>
    ) => {
      const read = await actual.revalidateInsideLock(...args);
      await mockRejectIfAt("locked-read");
      return read;
    },
  };
});
vi.mock("../../../utils/appointmentlock", async () => {
  const actual = await vi.importActual<
    typeof import("../../../utils/appointmentlock")
  >("../../../utils/appointmentlock");
  return {
    ...actual,
    lockRequestCap: async (
      ...args: Parameters<typeof actual.lockRequestCap>
    ) => {
      const lock = await actual.lockRequestCap(...args);
      await mockRejectIfAt("request-lock");
      return lock;
    },
  };
});
vi.mock("../../../lib/payments/pricing/derive-checkout-amount", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/pricing/derive-checkout-amount")
  >("../../../lib/payments/pricing/derive-checkout-amount");
  return {
    ...actual,
    deriveCheckoutAmount: async (
      ...args: Parameters<typeof actual.deriveCheckoutAmount>
    ) => {
      const derived = await actual.deriveCheckoutAmount(...args);
      await mockRejectIfAt("mint-pricing");
      return derived;
    },
  };
});

import { POST as requestTrial } from "../../../app/api/trials/route";
import { PATCH as patchSubscription } from "../../../app/api/bookings/subscriptions/[subscriptionId]/route";
import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";
import { mintApprovalPaymentAfterCommit } from "../../../lib/booking/approve-request";
import { handleCheckout } from "../../../lib/payments/checkout";
import { createApprovalPaymentIntent } from "../../../lib/payments/operations/approval-payment";
import { resolvePayPage } from "../../../lib/payments/pay-page";
import {
  applyBestEffortEffects,
  applyTransactionalEffects,
} from "../../../lib/moderation/side-effects";

/** The gateway double, its call record cleared for the case about to run. */
function clearedGateway(): typeof mockGateway {
  mockGateway.createPaymentIntent.mockClear();
  return mockGateway;
}

/** A paid trial held for a verified expert whose pay-link order lapsed, and its re-mint. */
async function lapsedPaidTrial() {
  const host = await seedHost();
  const plan = await seedTrialPlan(host, 50_000);
  const { res, buyer } = await postTrial(host, plan.id);
  expect(res.status).toBe(201);
  const trial = await prisma.trial.findFirstOrThrow({
    where: { mentorshipPlanId: plan.id },
    select: { id: true, appointmentId: true },
  });
  await prisma.payment.updateMany({
    where: { userId: buyer.userId },
    data: { paymentStatus: "EXPIRED" },
  });
  const remint = () =>
    createApprovalPaymentIntent({
      userId: buyer.userId,
      appointmentType: "TRIAL",
      trialId: trial.id,
      appointmentId: trial.appointmentId ?? undefined,
      planId: plan.id,
      paymentGateway: "RAZORPAY",
    });
  return { host, buyer, remint };
}

/** Runs a sale while the expert is rejected at `point`; resolves to its error or "done". */
async function rejectingAt(
  point: NonNullable<(typeof mockReject)["at"]>,
  host: SeededHost,
  run: () => Promise<unknown>,
): Promise<unknown> {
  mockReject.at = point;
  mockReject.profileId = host.expertProfileId;
  try {
    return await run().then(
      () => "done",
      (error: unknown) => error,
    );
  } finally {
    mockReject.at = null;
    mockReject.profileId = null;
  }
}

const setStatus = (host: SeededHost, status: ExpertVerificationStatus) =>
  prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: status },
  });

async function seedTrialPlan(host: SeededHost, trialPricePaise: number) {
  await publishEveryHour(host);
  return prisma.mentorshipPlan.create({
    data: {
      title: "Trial plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(trialPricePaise),
    },
  });
}

async function postTrial(host: SeededHost, planId: string) {
  const buyer = await seedBuyer();
  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };
  const startsAt = futureAt(3, 10);
  const res = await requestTrial(
    new NextRequest("http://localhost/api/trials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        learnerProfileId: buyer.learnerProfileId,
        expertProfileId: host.expertProfileId,
        mentorshipPlanId: planId,
        slot: {
          startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + 30 * 60_000).toISOString(),
        },
      }),
    }),
  );
  return { res, buyer };
}

async function postRequest(host: SeededHost, status: ExpertVerificationStatus) {
  await publishEveryHour(host);
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: {
      isAcceptingRequests: true,
      bookingMode: "REQUEST",
      verificationStatus: status,
    },
  });
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Requestable consultation",
      pricePaise: BigInt(100_000),
      expertProfileId: host.expertProfileId,
      durationInHours: 1,
    },
  });
  const row = await prisma.availabilityWindowCustom.findFirstOrThrow({
    where: { expertProfileId: host.expertProfileId },
    select: { id: true },
  });
  const consultee = await seedConsultee();
  sessionUser.current = { id: consultee.userId };
  const startsAt = futureAt(6, 10);
  const res = await requestForApproval(
    new NextRequest("https://x.test/api/scheduling/request-for-approval", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        expertProfileId: host.expertProfileId,
        consultationPlanId: plan.id,
        availabilityWindowCustomId: row.id,
        startsAt: startsAt.toISOString(),
        endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
      }),
    }),
  );
  return { res, planId: plan.id };
}

describe("an expert who is not verified takes no new booking", () => {
  it.each([
    ["free", 0],
    ["paid", 50_000],
  ])(
    "a %s trial is refused and writes nothing",
    async (_kind, price) => {
      const host = await seedHost();
      const plan = await seedTrialPlan(host, price);
      await setStatus(host, "PENDING_VERIFICATION");

      const { res, buyer } = await postTrial(host, plan.id);

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
      expect(
        await prisma.trial.count({ where: { mentorshipPlanId: plan.id } }),
      ).toBe(0);
      expect(
        await prisma.payment.count({ where: { userId: buyer.userId } }),
      ).toBe(0);
    },
    30_000,
  );

  it("a verified expert's paid trial is held and its pay-link minted", async () => {
    const host = await seedHost();
    const plan = await seedTrialPlan(host, 50_000);

    const gateway = clearedGateway();
    const { res, buyer } = await postTrial(host, plan.id);

    expect(res.status).toBe(201);
    const trial = await prisma.trial.findFirstOrThrow({
      where: { mentorshipPlanId: plan.id },
      select: { status: true },
    });
    expect(trial.status).toBe("AWAITING_PAYMENT");
    expect(
      await prisma.payment.count({
        where: { userId: buyer.userId, paymentStatus: "PENDING" },
      }),
    ).toBe(1);
    // The pending row carries the order this request minted.
    expect(gateway.createPaymentIntent).toHaveBeenCalledTimes(1);
    const minted = (await gateway.createPaymentIntent.mock.results[0]
      .value) as {
      id: string;
    };
    expect(
      await prisma.payment.count({
        where: {
          userId: buyer.userId,
          paymentStatus: "PENDING",
          paymentIntent: minted.id,
        },
      }),
    ).toBe(1);
  }, 30_000);

  it("a 1:1 request is refused and writes nothing; a verified expert's is held", async () => {
    const refused = await postRequest(await seedHost(), "REJECTED");
    expect(refused.res.status).toBe(409);
    expect(await refused.res.json()).toMatchObject({
      code: "EXPERT_NOT_VERIFIED",
    });
    expect(
      await prisma.consultation.count({
        where: { consultationPlanId: refused.planId },
      }),
    ).toBe(0);

    const verified = await postRequest(await seedHost(), "VERIFIED");
    expect(verified.res.status).toBe(201);
    expect(
      await prisma.consultation.count({
        where: { consultationPlanId: verified.planId },
      }),
    ).toBe(1);
  }, 30_000);

  it("checkout refuses an expert rejected between pricing and the lock, and writes no payment", async () => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await prisma.consultationPlan.create({
      data: {
        title: "Direct consultation",
        pricePaise: BigInt(100_000),
        expertProfileId: host.expertProfileId,
        durationInHours: 1,
      },
    });
    const buyer = await seedBuyer();

    const outcome = await rejectingAt("pricing", host, () =>
      handleCheckout(
        consultationCheckout(plan.id, futureAt(5, 11), `flip-${randomUUID()}`),
        buyer.userId,
      ),
    );

    expect(outcome).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
    expect(
      await prisma.payment.count({ where: { userId: buyer.userId } }),
    ).toBe(0);
    expect(
      await prisma.consultation.count({
        where: { consultationPlanId: plan.id },
      }),
    ).toBe(0);
  }, 30_000);
});

describe("a reject that lands mid-sale is seen by the write", () => {
  it.each([
    ["free", 0],
    ["paid", 50_000],
  ])(
    "a %s trial whose expert is rejected while it waits for the lock writes nothing",
    async (_kind, price) => {
      const host = await seedHost();
      const plan = await seedTrialPlan(host, price);

      let status = 0;
      let body: unknown = null;
      await rejectingAt("request-lock", host, async () => {
        const { res } = await postTrial(host, plan.id);
        status = res.status;
        body = await res.json();
      });

      expect(status).toBe(409);
      expect(body).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
      expect(
        await prisma.trial.count({ where: { mentorshipPlanId: plan.id } }),
      ).toBe(0);
      expect(
        await prisma.appointment.count({
          where: { trial: { mentorshipPlanId: plan.id } },
        }),
      ).toBe(0);
    },
    30_000,
  );

  it("a 1:1 request whose expert is rejected while it waits for the lock writes nothing", async () => {
    const host = await seedHost();
    let status = 0;
    let body: unknown = null;
    await rejectingAt("request-lock", host, async () => {
      const { res } = await postRequest(host, "VERIFIED");
      status = res.status;
      body = await res.json();
    });

    expect(status).toBe(409);
    expect(body).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
    expect(
      await prisma.consultation.count({
        where: {
          consultationPlan: { expertProfileId: host.expertProfileId },
        },
      }),
    ).toBe(0);
  }, 30_000);

  it.each([
    ["card", 100_000],
    ["zero-cash", 0],
  ])(
    "a %s checkout whose expert is rejected after the locked re-read commits no booking",
    async (_kind, price) => {
      const host = await seedHost();
      await publishEveryHour(host);
      const plan = await prisma.consultationPlan.create({
        data: {
          title: "Direct consultation",
          pricePaise: BigInt(price),
          expertProfileId: host.expertProfileId,
          durationInHours: 1,
        },
      });
      const buyer = await seedBuyer();
      const gateway = clearedGateway();

      const outcome = await rejectingAt("locked-read", host, () =>
        handleCheckout(
          consultationCheckout(
            plan.id,
            futureAt(5, 13),
            `flip-${randomUUID()}`,
          ),
          buyer.userId,
        ),
      );

      expect(outcome).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
      expect(
        await prisma.consultation.count({
          where: { consultationPlanId: plan.id },
        }),
      ).toBe(0);
      // A minted order is retired as an EXPIRED tombstone; nothing payable is left.
      expect(
        await prisma.payment.count({
          where: {
            userId: buyer.userId,
            paymentStatus: { in: ["PENDING", "SUCCEEDED"] },
          },
        }),
      ).toBe(0);
      const minted = await Promise.all(
        gateway.createPaymentIntent.mock.results.map(
          async (r) => ((await r.value) as { id: string }).id,
        ),
      );
      expect(minted).toHaveLength(price > 0 ? 1 : 0);
      for (const orderId of minted) {
        expect(
          await prisma.payment.findFirst({
            where: { paymentIntent: orderId },
            select: { paymentStatus: true },
          }),
        ).toEqual({ paymentStatus: "EXPIRED" });
      }
    },
    30_000,
  );

  it("a trial mint whose expert is rejected after pricing mints no order", async () => {
    const { host, buyer, remint } = await lapsedPaidTrial();
    const gateway = clearedGateway();

    const outcome = await rejectingAt("mint-pricing", host, () => remint());

    expect(outcome).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
    expect(gateway.createPaymentIntent).not.toHaveBeenCalled();
    expect(
      await prisma.payment.count({
        where: { userId: buyer.userId, paymentStatus: "PENDING" },
      }),
    ).toBe(0);
  }, 30_000);

  it("a trial mint whose expert is rejected during the gateway call leaves no payable order", async () => {
    const { host, buyer, remint } = await lapsedPaidTrial();
    const gateway = clearedGateway();

    const outcome = await rejectingAt("mint-gateway", host, () => remint());

    expect(outcome).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
    const minted = (await gateway.createPaymentIntent.mock.results[0]
      .value) as {
      id: string;
    };
    expect(
      await prisma.payment.count({
        where: { userId: buyer.userId, paymentStatus: "PENDING" },
      }),
    ).toBe(0);
    // The order minted during the call is recorded, never left payable.
    expect(
      await prisma.payment.findFirst({
        where: { paymentIntent: minted.id },
        select: { paymentStatus: true },
      }),
    ).toEqual({ paymentStatus: "EXPIRED" });
  }, 30_000);

  it("a pay link re-minted while its expert is rejected says the expert isn't taking bookings", async () => {
    const host = await seedHost();
    const plan = await seedTrialPlan(host, 50_000);
    const { res, buyer } = await postTrial(host, plan.id);
    expect(res.status).toBe(201);
    const lapsed = await prisma.payment.findFirstOrThrow({
      where: { userId: buyer.userId, paymentStatus: "PENDING" },
      select: { id: true },
    });
    await prisma.payment.update({
      where: { id: lapsed.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    let state: unknown = null;
    await rejectingAt("mint-pricing", host, async () => {
      state = await resolvePayPage(lapsed.id, buyer.userId);
    });

    expect(state).toMatchObject({
      kind: "unpayable",
      message:
        "This expert isn't taking bookings right now. If you were charged, the money is refunded automatically.",
    });
  }, 30_000);

  it("a deleted expert whose status still reads VERIFIED takes no pay link", async () => {
    const host = await seedHost();
    const unpaid = await seedOneToOne(
      "consultation",
      host,
      await seedConsultee(),
      { startsAt: futureAt(9, 9), endsAt: futureAt(9, 10) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { deletedAt: new Date() },
    });

    const mint = await mintApprovalPaymentAfterCommit({
      kind: "consultation",
      id: unpaid.consultationId!,
    });

    expect(mint.status === "mint_failed" && mint.error).toMatchObject({
      code: "EXPERT_NOT_VERIFIED",
    });
    expect(
      await prisma.payment.count({
        where: { appointmentId: unpaid.appointmentId },
      }),
    ).toBe(0);
  }, 30_000);
});

describe("an approval refused for an unverified expert", () => {
  it("answers 409 and never reports the refusal to Sentry", async () => {
    const host = await seedHost();
    const request = await seedOneToOne(
      "subscription",
      host,
      await seedConsultee(),
      { startsAt: futureAt(7, 9), endsAt: futureAt(7, 10) },
      {
        status: "PENDING",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    await setStatus(host, "PENDING_VERIFICATION");
    sessionUser.current = {
      id: host.userId,
      role: "CONSULTANT",
      expertProfileId: host.expertProfileId,
      learnerProfileId: null,
    };
    const sentry = (await import("@sentry/nextjs")) as unknown as {
      captureException: Mock;
    };
    sentry.captureException.mockClear();

    const res = await patchSubscription(
      new NextRequest(
        `https://x.test/api/bookings/subscriptions/${request.mentorshipId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "APPROVED" }),
        },
      ),
      { params: Promise.resolve({ subscriptionId: request.mentorshipId! }) },
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
    expect(sentry.captureException).not.toHaveBeenCalled();
  }, 30_000);
});

describe("a moderation reject stops new sales and honours what is booked", () => {
  it("refuses an approved link's mint for an expert who is not verified", async () => {
    const host = await seedHost();
    const unpaid = await seedOneToOne(
      "consultation",
      host,
      await seedConsultee(),
      { startsAt: futureAt(9, 9), endsAt: futureAt(9, 10) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    await setStatus(host, "PENDING_VERIFICATION");

    const mint = await mintApprovalPaymentAfterCommit({
      kind: "consultation",
      id: unpaid.consultationId!,
    });

    expect(mint.status).toBe("mint_failed");
    expect(mint.status === "mint_failed" && mint.error).toMatchObject({
      code: "EXPERT_NOT_VERIFIED",
    });
    expect(
      await prisma.payment.count({
        where: { appointmentId: unpaid.appointmentId },
      }),
    ).toBe(0);
  }, 30_000);

  it("expires the unpaid approved link and leaves the paid future session as it was", async () => {
    const host = await seedHost();
    const paidBuyer = await seedConsultee();
    const paid = await seedOneToOne(
      "consultation",
      host,
      paidBuyer,
      { startsAt: futureAt(8, 9), endsAt: futureAt(8, 10) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    const unpaidBuyer = await seedConsultee();
    const unpaid = await seedOneToOne(
      "consultation",
      host,
      unpaidBuyer,
      { startsAt: futureAt(9, 9), endsAt: futureAt(9, 10) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    const staff = await seedConsultee();

    // The reject as the action route runs it: the transaction, then phase 2.
    const input = {
      actionType: "PROFILE_UNVERIFIED" as const,
      report: {
        id: randomUUID(),
        type: "PROFILE" as const,
        targetUserId: host.userId,
        reviewId: null,
      },
      staffUserId: staff.userId,
    };
    const effects = await prisma.$transaction((tx) =>
      applyTransactionalEffects(tx, input),
    );
    await applyBestEffortEffects(input, effects);

    // The reject expired the link itself, so nothing is left to mint.
    const unpaidRow = await prisma.consultation.findUniqueOrThrow({
      where: { id: unpaid.consultationId! },
      select: { status: true },
    });
    expect(unpaidRow.status).toBe("EXPIRED");
    const mint = await mintApprovalPaymentAfterCommit({
      kind: "consultation",
      id: unpaid.consultationId!,
    });
    expect(mint.status).toBe("not_delivered");
    expect(
      await prisma.payment.count({
        where: { appointmentId: unpaid.appointmentId },
      }),
    ).toBe(0);

    expect(effects.unverifiedConsultantProfileId).toBe(host.expertProfileId);
    const kept = await prisma.consultation.findUniqueOrThrow({
      where: { id: paid.consultationId! },
      select: {
        status: true,
        appointment: {
          select: {
            occurrences: {
              select: { completionStatus: true, deletedAt: true },
            },
            payments: { select: { paymentStatus: true } },
          },
        },
      },
    });
    expect(kept).toEqual({
      status: "APPROVED",
      appointment: {
        occurrences: [{ completionStatus: "SCHEDULED", deletedAt: null }],
        payments: [{ paymentStatus: "SUCCEEDED" }],
      },
    });
  }, 30_000);

  it("refuses the re-mint of a rejected expert's paid trial whose order lapsed", async () => {
    const { host, buyer, remint } = await lapsedPaidTrial();
    await setStatus(host, "REJECTED");

    const outcome = await remint().then(
      () => "minted",
      (error: unknown) => error,
    );

    expect(outcome).toMatchObject({ code: "EXPERT_NOT_VERIFIED" });
    expect(
      await prisma.payment.count({
        where: { userId: buyer.userId, paymentStatus: "PENDING" },
      }),
    ).toBe(0);
  }, 30_000);
});
