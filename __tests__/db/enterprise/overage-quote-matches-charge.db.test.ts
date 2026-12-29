/**
 * What the checkout page quotes for a booking past a programme's limit is what the booking then charges, on
 * real Postgres: the quote route and the checkout run over the same plan, member and programme. Checkout meters
 * the price with GST; a mentorship's sessions are metered by the allocator at their share of the list price.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireOrgAccess: async (organizationId: string) => {
    const { default: db } = await import("../../../lib/prisma");
    const { sessionUser } = await import("../booking/harness-session");
    const userId = String(sessionUser.current?.id);
    return {
      session: { user: { id: userId } },
      member: await db.orgMembership.findUniqueOrThrow({
        where: { userId_organizationId: { userId, organizationId } },
      }),
    };
  },
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-session")>(
      "../booking/harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).consentGrantedMock(),
);
const noop = vi.hoisted(
  () => async () =>
    (
      await vi.importActual<typeof import("../../fixtures/noop-module")>(
        "../../fixtures/noop-module",
      )
    ).noopModule(),
);
vi.mock("../../../lib/novu", noop);
vi.mock("../../../lib/novu/org-workflows", noop);
vi.mock("../../../lib/stream/access-revocation", noop);

import { GET as quoteRoute } from "../../../app/api/organizations/[orgId]/checkout/overage-preview/route";
import { recordMentorshipAllocationCap } from "../../../lib/booking/allocation/commit/mentorship-cap";
import { handleCheckout } from "../../../lib/payments/checkout";
import prisma from "../../../lib/prisma";
import { CheckoutPreviewResponseSchema } from "../../../schemas/organizations";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import { seedClassUnderWay } from "../booking/harness-class-series";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "../booking/harness-host";
import {
  seedInvoicedMember,
  seedLicensedMember,
  seedWalletMember,
} from "../booking/harness-overage";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";
import { sessionUser } from "../booking/harness-session";

runAsRegisteredPlatform();

type CheckoutBody = Parameters<typeof handleCheckout>[0];
type PoolTerms = Prisma.CreditPoolConfigUncheckedUpdateManyInput;
type SeatTerms = Prisma.LicensedSeatConfigUncheckedUpdateManyInput;

const ofOrg = (orgId: string) => ({
  program: { contract: { organizationId: orgId } },
});

/** A member of a wallet organisation whose credit pool covers every kind of booking on these terms. */
async function poolMember(
  terms: PoolTerms,
  seed: typeof seedInvoicedMember = (id) => seedWalletMember(id, 10_000_000),
) {
  const buyer = await seedBuyer();
  const { orgId } = await seed(buyer.userId);
  await prisma.creditPoolConfig.updateMany({
    where: ofOrg(orgId),
    data: { overageSurchargeBps: 1_000, ...terms },
  });
  return coversEverything(buyer, orgId);
}

/** A member of a licensed organisation whose seat covers `cap` sessions of any kind on these terms. */
async function seatMember(cap: number, terms: SeatTerms) {
  const buyer = await seedBuyer();
  const { orgId } = await seedLicensedMember(buyer.userId, cap);
  await prisma.licensedSeatConfig.updateMany({
    where: ofOrg(orgId),
    data: { overageSurchargeBps: 1_000, ...terms },
  });
  return coversEverything(buyer, orgId);
}

async function coversEverything(
  buyer: Awaited<ReturnType<typeof seedBuyer>>,
  orgId: string,
) {
  await prisma.program.updateMany({
    where: { contract: { organizationId: orgId } },
    data: { coveredPlanTypes: [] },
  });
  return { ...buyer, orgId };
}
type Member = Awaited<ReturnType<typeof coversEverything>>;

/** The page's quote for `body` billed to the member's organisation. */
async function quote(
  member: Member,
  body: Pick<CheckoutBody, "appointmentType" | "planId"> & {
    eventId?: string;
    discountCode?: string;
  },
) {
  sessionUser.current = { id: member.userId, role: "LEARNER" };
  const query = new URLSearchParams({
    planType: body.appointmentType,
    planId: body.planId,
    ...(body.eventId ? { eventId: body.eventId } : {}),
    ...(body.discountCode ? { discountCode: body.discountCode } : {}),
  });
  const res = await quoteRoute(
    new NextRequest(`http://localhost/api/quote?${query}`),
    { params: Promise.resolve({ orgId: member.orgId }) },
  );
  expect(res.status).toBe(200);
  return CheckoutPreviewResponseSchema.parse(await res.json());
}

const book = (member: Member, body: CheckoutBody) =>
  handleCheckout({ ...body, organizationId: member.orgId }, member.userId);

/** Every over-cap charge recorded for the member's programme, GST included. */
const charged = async (member: Member) =>
  (
    await prisma.overageEvent.findMany({
      where: {
        programAssignment: ofOrg(member.orgId),
      },
      select: { marginalPaise: true },
    })
  ).map((e) => Number(e.marginalPaise));

/** A ₹2,000.00 consultation: ₹2,360.00 with GST. */
async function consultation() {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Quoted consultation");
  await prisma.consultationPlan.update({
    where: { id: plan.id },
    data: { pricePaise: 200_000 },
  });
  return consultationCheckout(plan.id, futureAt(6, 10), `q-${randomUUID()}`);
}

describe("a ₹2,000.00 consultation on a credit pool of ₹1,360.00 with a 10% surcharge", () => {
  // ₹2,360.00 less the pool leaves ₹1,000.00, plus ₹100.00 and its ₹18.00 GST.
  it.each([
    ["CHARGE_MEMBER", "MEMBER"],
    ["CHARGE_ORG", "ORG"],
  ] as const)(
    "quotes the ₹1,118.00 it charges (%s)",
    async (overageBehavior, chargeTo) => {
      const body = await consultation();
      const member = await poolMember({
        overageBehavior,
        creditBudgetPaise: 136_000,
      });

      expect(await quote(member, body)).toMatchObject({
        marginalPaise: 111_800,
        chargeTo,
        willBlock: false,
      });
      await book(member, body);
      expect(await charged(member)).toEqual([111_800]);
    },
  );

  it("quotes a refusal when only the price with GST passes the cycle's ceiling", async () => {
    const body = await consultation();
    // ₹1,100.00 without tax is one paisa over; the list price alone would leave ₹704.00.
    const member = await poolMember({
      overageBehavior: "CHARGE_MEMBER",
      creditBudgetPaise: 136_000,
      maxOveragePerCyclePaise: 109_999,
    });

    expect((await quote(member, body)).willBlock).toBe(true);
    await expect(book(member, body)).rejects.toMatchObject({
      code: "PROGRAM_CAP_EXHAUSTED",
    });
  });

  it("quotes a refusal when only the price with GST passes a programme that blocks", async () => {
    const body = await consultation();
    const member = await poolMember({
      overageBehavior: "BLOCK",
      creditBudgetPaise: 210_000,
    });

    expect((await quote(member, body)).willBlock).toBe(true);
    await expect(book(member, body)).rejects.toMatchObject({
      code: "PROGRAM_SESSION_CAP_REACHED",
    });
  });

  it("follows the discount code the page applied", async () => {
    const body = await consultation();
    const member = await poolMember({
      overageBehavior: "CHARGE_MEMBER",
      creditBudgetPaise: 136_000,
    });
    const { code: discountCode } = await prisma.discountCode.create({
      data: {
        code: `QUOTE-${randomUUID().slice(0, 8).toUpperCase()}`,
        description: "quote",
        discountType: "FIXED_AMOUNT",
        amountPaise: 10_000,
        maxUses: 10,
      },
    });

    const { marginalPaise } = await quote(member, { ...body, discountCode });
    await book(member, { ...body, discountCode });
    expect(marginalPaise).toBeLessThan(111_800);
    expect(await charged(member)).toEqual([marginalPaise]);
  });

  it.each([
    ["the member, always in India", "CHARGE_MEMBER", 111_800],
    ["an export-zero-rated organisation", "CHARGE_ORG", 110_000],
  ] as const)(
    "adds the surcharge's GST for the one who pays it: %s",
    async (_payer, overageBehavior, expected) => {
      vi.stubEnv("PLATFORM_LUT_NUMBER", "AD0604270099999");
      vi.stubEnv("PLATFORM_LUT_VALID_TILL", "2099-03-31");
      try {
        const body = await consultation();
        const member = await poolMember({
          overageBehavior,
          creditBudgetPaise: 136_000,
        });
        await prisma.organization.update({
          where: { id: member.orgId },
          data: { dataResidencyRegion: "US" },
        });

        expect((await quote(member, body)).marginalPaise).toBe(expected);
        await book(member, body);
        expect(await charged(member)).toEqual([expected]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("warns of no charge when the member's own card pays the whole price", async () => {
    const body = await consultation();
    const member = await poolMember({
      overageBehavior: "CHARGE_MEMBER",
      creditBudgetPaise: 136_000,
    });
    await prisma.billingAccount.updateMany({
      where: { ownerOrgId: member.orgId },
      data: { fundingSource: "PERSONAL", walletBalancePaise: null },
    });

    expect(await quote(member, body)).toMatchObject({
      applicable: false,
      marginalPaise: 0,
    });
  });
});

it.each(["CHARGE_MEMBER", "CHARGE_ORG"] as const)(
  "quotes a licensed seat's charge under its price cap (%s)",
  async (overageBehavior) => {
    const body = await consultation();
    // ₹2,360.00 is capped at ₹2,200.00; the list price would sit under the cap.
    const member = await seatMember(0, {
      overageBehavior,
      priceCapPerEngagementPaise: 220_000,
    });

    const { marginalPaise } = await quote(member, body);
    await book(member, body);
    // ₹2,200.00 plus ₹220.00 and its ₹39.60 GST.
    expect(marginalPaise).toBe(245_960);
    expect(await charged(member)).toEqual([245_960]);
  },
);

it("quotes a webinar seat with its GST", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 200_000 });
  const body = seatCheckoutInput(webinar, `q-${randomUUID()}`);
  const member = await poolMember(
    { overageBehavior: "CHARGE_ORG", creditBudgetPaise: 136_000 },
    seedInvoicedMember,
  );

  // An organisation billed by invoice needs a verified domain, so only the quote runs on that rail.
  expect((await quote(member, body)).marginalPaise).toBe(111_800);
  const wallet = await poolMember({
    overageBehavior: "CHARGE_ORG",
    creditBudgetPaise: 136_000,
  });
  await book(wallet, body);
  expect(await charged(wallet)).toEqual([111_800]);
});

it("quotes a class by the sessions a late joiner is sold, at their share of the price", async () => {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
  // Ten sessions for ₹10,000.00, three gone: seven for ₹7,000.00, ₹8,260.00 with GST.
  const { classId } = await seedClassUnderWay(host, {
    price: 1_000_000,
    sessions: 10,
    delivered: 3,
  });
  const { classPlanId } = await prisma.class.findUniqueOrThrow({
    where: { id: classId },
    select: { classPlanId: true },
  });
  await prisma.classPlan.update({
    where: { id: classPlanId },
    data: { lateJoinUntilSession: 10 },
  });
  const body = {
    appointmentType: "CLASS" as const,
    planId: classPlanId,
    eventId: classId,
    classSessionsShown: [4, 5, 6, 7, 8, 9, 10],
    paymentGateway: "RAZORPAY" as const,
    clientIdempotencyKey: `q-${randomUUID()}`,
    consumerStateCode: "29",
  };
  const member = await seatMember(5, { overageBehavior: "CHARGE_MEMBER" });

  const { marginalPaise } = await quote(member, body);
  await book(member, body);
  // Two sessions over the five covered: ₹2,360.00 plus ₹236.00 and its ₹42.48 GST.
  expect(marginalPaise).toBe(263_848);
  expect(await charged(member)).toEqual([263_848]);
});

it("quotes a mentorship by all its sessions at their share of the list price, as allocation charges them", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Quoted mentorship",
      pricePaise: 400_000,
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
    },
  });
  const body = {
    appointmentType: "MENTORSHIP" as const,
    planId: plan.id,
    paymentGateway: "RAZORPAY" as const,
    clientIdempotencyKey: `q-${randomUUID()}`,
    consumerStateCode: "29",
  };
  const member = await seatMember(1, { overageBehavior: "CHARGE_MEMBER" });

  const { marginalPaise } = await quote(member, body);
  await book(member, body);
  const { id: mentorshipId, appointment } =
    await prisma.mentorship.findFirstOrThrow({
      where: { requestedById: member.learnerProfileId },
      select: { id: true, appointment: { select: { id: true } } },
    });
  const sessions = await prisma.appointmentOccurrence.createManyAndReturn({
    data: [1, 2, 3, 4].map((ordinal) => ({
      appointmentId: appointment!.id,
      ordinal,
      startsAt: futureAt(6 + ordinal, 10),
      endsAt: new Date(futureAt(6 + ordinal, 10).getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId: host.expertProfileId,
    })),
    select: { id: true },
  });
  await prisma.$transaction((tx) =>
    recordMentorshipAllocationCap(
      tx,
      mentorshipId,
      member.userId,
      sessions.map((s) => s.id),
    ),
  );

  // Three of four sessions over: ₹3,000.00 plus ₹300.00 and its ₹54.00 GST.
  expect(marginalPaise).toBe(335_400);
  expect(await charged(member)).toEqual([335_400]);
});
