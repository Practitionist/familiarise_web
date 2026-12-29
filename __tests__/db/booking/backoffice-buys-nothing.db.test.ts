/**
 * A STAFF or ADMIN account is refused at every door that starts a booking or
 * takes a product outside checkout, and nothing is stored. Real Postgres.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-request-doors";
import { randomUUID } from "node:crypto";
import type { PlatformRole } from "@prisma/client";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "./harness";
import { sessionUser } from "./harness-edges";
import {
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

vi.mock("../../../lib/payments/core/razorpay", () => ({
  createRazorpayOrder: vi.fn(async () => ({
    id: `order_${globalThis.crypto.randomUUID()}`,
    amount: 50_000,
    currency: "INR",
  })),
  cancelRazorpayOrder: vi.fn(),
}));
vi.mock("../../../lib/payments/core/saved-card-customer", () => ({
  savedCardCustomerId: vi.fn(async () => undefined),
}));

import { POST as claimProduct } from "../../../app/api/digital-products/[productId]/claim/route";
import { POST as buyProduct } from "../../../app/api/digital-products/[productId]/purchase/route";
import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";
import { POST as requestTrial } from "../../../app/api/trials/route";

const BOOK =
  "Back-office accounts can't book. Sign in with a personal account to book. You have not been charged.";
const PRODUCT =
  "Back-office accounts can't buy or claim products. Sign in with a personal account to get this one. You have not been charged.";

const post = (body: object) =>
  new NextRequest("http://localhost/x", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

async function seedOpenHost() {
  const host = await seedHost();
  await publishEveryHour(host);
  return host;
}

/** An account that kept a learner profile from before it joined the back office. */
async function signIn(role: PlatformRole) {
  const buyer = await seedBuyer();
  await prisma.user.update({ where: { id: buyer.userId }, data: { role } });
  sessionUser.current = {
    id: buyer.userId,
    role,
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };
  return buyer;
}
type Buyer = Awaited<ReturnType<typeof signIn>>;

async function seedProduct(pricePaise: number) {
  const { expertProfileId } = await seedHost();
  const { id } = await prisma.digitalProduct.create({
    data: {
      expertProfileId,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(pricePaise),
      status: "PUBLISHED",
      publishedAt: new Date(),
    },
    select: { id: true },
  });
  await prisma.digitalProductAsset.create({
    data: {
      productId: id,
      storageKey: `products/${id}/${randomUUID()}.pdf`,
      originalName: "Guide.pdf",
      mimeType: "application/pdf",
      sizeBytes: BigInt(1024),
      status: "VERIFIED",
      verifiedAt: new Date(),
    },
  });
  return { params: Promise.resolve({ productId: id }) };
}

const DOORS: {
  name: string;
  sentence: string;
  ask: (buyer: Buyer) => Promise<Response>;
}[] = [
  {
    name: "a request for approval",
    sentence: BOOK,
    ask: async () => {
      const host = await seedOpenHost();
      const published = await prisma.availabilityWindowCustom.findFirstOrThrow({
        where: { expertProfileId: host.expertProfileId },
        select: { id: true },
      });
      await prisma.expertProfile.update({
        where: { id: host.expertProfileId },
        data: { bookingMode: "REQUEST" },
      });
      const plan = await seedConsultationPlan(host, "Back-office request");
      const startsAt = futureAt(4, 11);
      return requestForApproval(
        post({
          expertProfileId: host.expertProfileId,
          consultationPlanId: plan.id,
          availabilityWindowCustomId: published.id,
          startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
        }),
      );
    },
  },
  {
    name: "a trial request",
    sentence: BOOK,
    ask: async (buyer) => {
      const host = await seedOpenHost();
      const plan = await prisma.mentorshipPlan.create({
        data: {
          title: "Back-office trial",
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
      return requestTrial(
        post({
          learnerProfileId: buyer.learnerProfileId,
          expertProfileId: host.expertProfileId,
          mentorshipPlanId: plan.id,
          slot: {
            startsAt: startsAt.toISOString(),
            endsAt: new Date(startsAt.getTime() + HOUR_MS / 2).toISOString(),
          },
        }),
      );
    },
  },
  {
    name: "a free product",
    sentence: PRODUCT,
    ask: async () => claimProduct(post({}), await seedProduct(0)),
  },
  {
    name: "a paid product",
    sentence: PRODUCT,
    ask: async () =>
      buyProduct(
        post({ refundWindowAcknowledged: true }),
        await seedProduct(50_000),
      ),
  },
];

const storedFor = async (buyer: Buyer) => ({
  requests: await prisma.consultation.count({
    where: { requestedById: buyer.learnerProfileId },
  }),
  trials: await prisma.trial.count({
    where: { learnerProfileId: buyer.learnerProfileId },
  }),
  purchases: await prisma.digitalProductPurchase.count({
    where: { buyerId: buyer.userId },
  }),
});

describe.each(DOORS)("$name", ({ sentence, ask }) => {
  it.each(["STAFF", "ADMIN"] as const)(
    "refuses a %s account and stores nothing",
    async (role) => {
      const buyer = await signIn(role);
      const response = await ask(buyer);
      expect({ status: response.status, ...(await response.json()) }).toEqual({
        status: 403,
        error: sentence,
        code: "PERSONAL_ACCOUNT_REQUIRED",
      });
      expect(await storedFor(buyer)).toEqual({
        requests: 0,
        trials: 0,
        purchases: 0,
      });
    },
  );

  it("still serves a personal account", async () => {
    const buyer = await signIn("USER");
    expect((await ask(buyer)).status).toBe(201);
  });
});
