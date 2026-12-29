/**
 * Every door that books for a learner against the real erasure of the same
 * learner, on real Postgres with two transactions in both orders: a booking
 * that reaches the account while the erasure holds it is refused and leaves
 * nothing live, and an erasure that reaches the account while the booking holds
 * it waits, counts the booking and rolls back. An open erasure request refuses
 * the same doors before any erasure runs.
 */
import { describe, expect, it, vi } from "vitest";
import "../../fixtures/erasure-vendors-succeed";
import "./harness-request-doors";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { holdOpen, openDuringErasure } from "../erasure-harness";
import { waitForLockWaiters } from "../seed";
import { futureAt, seedHost, HOUR_MS, type SeededLearner } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";
import { seatCheckoutInput, seedWebinar } from "./harness-seats";
import { sessionUser } from "./harness-edges";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async () => {
    const id = `order_${globalThis.crypto.randomUUID()}`;
    return { id, client_secret: id };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));

import { ErasureBlockedByBookingsError } from "../../../lib/compliance/erasure/scrub-user";
import { handleCheckout } from "../../../lib/payments/checkout";
import { POST as requestTrial } from "../../../app/api/trials/route";
import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";
import { POST as withdrawErasure } from "../../../app/api/users/me/erasure-requests/withdraw/route";

/** What a door answered: null for a booking, else the refusal's code. */
type Answer = { refusedWith: string | null };
type Door = {
  name: string;
  /** Seeds the expert's side; `book` sends the learner's request. */
  open: (
    buyer: SeededLearner,
  ) => Promise<{ expertProfileId: string; book: () => Promise<Answer> }>;
};

async function answerOf(response: Response): Promise<Answer> {
  if (response.status === 201) return { refusedWith: null };
  const { code, error } = (await response.json()) as {
    code?: string;
    error?: string;
  };
  return { refusedWith: code ?? error ?? String(response.status) };
}

const checkoutAnswer = (checkout: Promise<unknown>): Promise<Answer> =>
  checkout.then(
    () => ({ refusedWith: null }),
    (error: { code?: string; message?: string }) => ({
      refusedWith: error.code ?? error.message ?? "unknown",
    }),
  );

const post = (path: string, body: object) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

/** A verified expert open at every hour, and the published row a 1:1 body names. */
async function seedOpenHost() {
  const host = await seedHost();
  await publishEveryHour(host);
  const published = await prisma.availabilityWindowCustom.findFirstOrThrow({
    where: { expertProfileId: host.expertProfileId },
    select: { id: true },
  });
  return { host, publishedId: published.id };
}

const DOORS: Door[] = [
  {
    name: "a free trial",
    open: async (buyer) => {
      const { host } = await seedOpenHost();
      const plan = await prisma.mentorshipPlan.create({
        data: {
          title: "Trial during erasure",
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
      const startsAt = futureAt(3, 10);
      return {
        expertProfileId: host.expertProfileId,
        book: async () =>
          answerOf(
            await requestTrial(
              post("/api/trials", {
                learnerProfileId: buyer.learnerProfileId,
                expertProfileId: host.expertProfileId,
                mentorshipPlanId: plan.id,
                slot: {
                  startsAt: startsAt.toISOString(),
                  endsAt: new Date(startsAt.getTime() + HOUR_MS / 2),
                },
              }),
            ),
          ),
      };
    },
  },
  {
    name: "a request for approval",
    open: async () => {
      const { host, publishedId } = await seedOpenHost();
      await prisma.expertProfile.update({
        where: { id: host.expertProfileId },
        data: { bookingMode: "REQUEST" },
      });
      const plan = await seedConsultationPlan(host, "Request during erasure");
      const startsAt = futureAt(4, 11);
      return {
        expertProfileId: host.expertProfileId,
        book: async () =>
          answerOf(
            await requestForApproval(
              post("/api/scheduling/request-for-approval", {
                expertProfileId: host.expertProfileId,
                consultationPlanId: plan.id,
                availabilityWindowCustomId: publishedId,
                startsAt: startsAt.toISOString(),
                endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
              }),
            ),
          ),
      };
    },
  },
  {
    name: "a consultation checkout",
    open: async (buyer) => {
      const { host, publishedId } = await seedOpenHost();
      await prisma.expertProfile.update({
        where: { id: host.expertProfileId },
        data: { bookingMode: "INSTANT" },
      });
      const plan = await seedConsultationPlan(host, "Checkout during erasure");
      return {
        expertProfileId: host.expertProfileId,
        book: () =>
          checkoutAnswer(
            handleCheckout(
              {
                ...consultationCheckout(
                  plan.id,
                  futureAt(5, 9),
                  `erasure-${randomUUID()}`,
                ),
                availabilityWindowCustomId: publishedId,
              },
              buyer.userId,
            ),
          ),
      };
    },
  },
  {
    name: "a webinar seat checkout",
    open: async (buyer) => {
      const webinar = await seedWebinar({ capacity: 5 });
      return {
        expertProfileId: webinar.host.expertProfileId,
        book: () =>
          checkoutAnswer(
            handleCheckout(
              seatCheckoutInput(webinar, `erasure-${randomUUID()}`),
              buyer.userId,
            ),
          ),
      };
    },
  },
];

/** A learner who can buy, signed in with one session, as every door reads them. */
async function signedInBuyer(): Promise<SeededLearner> {
  const buyer = await seedBuyer();
  await prisma.session.create({
    data: {
      token: randomUUID(),
      userId: buyer.userId,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });
  sessionUser.current = {
    id: buyer.userId,
    role: "USER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };
  return buyer;
}

/** The learner's live places and payable orders: what a booking leaves behind. */
async function leftLive(userId: string) {
  return {
    places: await prisma.appointmentParticipant.count({
      where: { userId, status: { in: ["HELD", "CONFIRMED"] } },
    }),
    payableOrders: await prisma.payment.count({
      where: { userId, paymentStatus: "PENDING" },
    }),
  };
}

const erasedAtOf = async (userId: string) =>
  (
    await prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { erasedAt: true },
    })
  ).erasedAt;

describe.each(DOORS)("$name", ({ open }) => {
  it("is refused when the erasure reached the account first", async () => {
    const buyer = await signedInBuyer();
    const { book } = await open(buyer);

    const answer = await openDuringErasure(buyer.userId, book);

    expect(answer).toEqual({ refusedWith: "ACCOUNT_CLOSING" });
    expect(await erasedAtOf(buyer.userId)).toBeInstanceOf(Date);
    expect(await leftLive(buyer.userId)).toEqual({
      places: 0,
      payableOrders: 0,
    });
  });

  it("stands when it reached the account first, and the erasure rolls back", async () => {
    const { scrubUser } =
      await import("../../../lib/compliance/erasure/scrub-user");
    const buyer = await signedInBuyer();
    const { expertProfileId, book } = await open(buyer);
    // The booking stops at the expert's standing, one statement after it took the learner's account.
    const expert = await holdOpen(
      (tx) =>
        tx.$queryRaw`SELECT 1 FROM "ExpertProfile" WHERE "id" = ${expertProfileId} FOR UPDATE`,
    );
    const booking = book();
    let erasure: Promise<unknown> | undefined;
    try {
      await waitForLockWaiters(1);
      erasure = scrubUser(prisma, buyer.userId).then(
        () => "erased",
        (error: unknown) => error,
      );
      await waitForLockWaiters(2);
    } finally {
      await expert.release();
    }

    expect(await booking).toEqual({ refusedWith: null });
    expect(await erasure).toBeInstanceOf(ErasureBlockedByBookingsError);
    expect(await erasedAtOf(buyer.userId)).toBeNull();
    expect((await leftLive(buyer.userId)).places).toBe(1);
  });

  it("is refused while the learner's erasure request is open, and books once they take it back", async () => {
    const buyer = await signedInBuyer();
    const { book } = await open(buyer);
    await prisma.erasureRequest.create({ data: { userId: buyer.userId } });

    expect(await book()).toEqual({ refusedWith: "ACCOUNT_CLOSING" });
    expect(await leftLive(buyer.userId)).toEqual({
      places: 0,
      payableOrders: 0,
    });

    expect((await withdrawErasure()).status).toBe(200);
    expect(await book()).toEqual({ refusedWith: null });
    expect((await leftLive(buyer.userId)).places).toBe(1);
  });
});
