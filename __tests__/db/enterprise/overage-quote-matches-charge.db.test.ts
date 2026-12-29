/**
 * What the checkout page quotes for a booking past a programme's limit is what the booking then charges, on
 * real Postgres: the quote route and the checkout run over the same plan, member and programme. Checkout meters
 * the price with GST; a mentorship's sessions are metered by the allocator at their share of the list price, and
 * a programme that blocks sells one only while a session fits the period it starts in. Only a booking the
 * organisation pays for counts toward the limit.
 */
import { randomUUID } from "node:crypto";
import type { FundingSource, Prisma } from "@prisma/client";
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
import {
  ProgramAssignmentLimitError,
  reverseBookingUtilization,
} from "../../../lib/api/organizations/program-helpers";
import { recordMentorshipAllocationCap } from "../../../lib/booking/allocation/commit/mentorship-cap";
import { getOrgAnalytics } from "../../../lib/data/org-analytics";
import { readBookingProgram } from "../../../lib/data/org-booking-facts";
import { getMyProgramData } from "../../../lib/data/org-member-program";
import { handleCheckout } from "../../../lib/payments/checkout";
import { revalidateInsideLock } from "../../../lib/payments/checkout/revalidate";
import { cancelPendingCheckout } from "../../../lib/payments/operations/cancel-pending";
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
    schedulingPeriodStartsAt?: string;
    renewsMentorshipId?: string;
  },
) {
  sessionUser.current = { id: member.userId, role: "LEARNER" };
  const query = new URLSearchParams({
    planType: body.appointmentType,
    planId: body.planId,
    ...(body.eventId ? { eventId: body.eventId } : {}),
    ...(body.discountCode ? { discountCode: body.discountCode } : {}),
    ...(body.schedulingPeriodStartsAt
      ? { schedulingPeriodStartsAt: body.schedulingPeriodStartsAt }
      : {}),
    ...(body.renewsMentorshipId
      ? { renewsMentorshipId: body.renewsMentorshipId }
      : {}),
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

/** The last seven sessions of a class of ten for ₹10,000.00: ₹7,000.00, ₹8,260.00 with GST. */
async function lateClassSeat() {
  const host = await seedHost();
  await prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data: { verificationStatus: "VERIFIED" },
  });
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
  return {
    appointmentType: "CLASS" as const,
    planId: classPlanId,
    eventId: classId,
    classSessionsShown: [4, 5, 6, 7, 8, 9, 10],
    paymentGateway: "RAZORPAY" as const,
    clientIdempotencyKey: `q-${randomUUID()}`,
    consumerStateCode: "29",
  };
}

it("quotes a class by the sessions a late joiner is sold, at their share of the price", async () => {
  const body = await lateClassSeat();
  const member = await seatMember(5, { overageBehavior: "CHARGE_MEMBER" });

  const { marginalPaise } = await quote(member, body);
  await book(member, body);
  // Two sessions over the five covered: ₹2,360.00 plus ₹236.00 and its ₹42.48 GST.
  expect(marginalPaise).toBe(263_848);
  expect(await charged(member)).toEqual([263_848]);
  // Each of the seven sessions is named, so a replay counts none of them twice.
  const { appointmentIds, programAssignment } =
    await prisma.bookingUtilization.findFirstOrThrow({
      where: { programAssignment: ofOrg(member.orgId) },
      select: {
        appointmentIds: true,
        programAssignment: { select: { engagementsUsed: true } },
      },
    });
  expect(new Set(appointmentIds).size).toBe(7);
  expect(programAssignment.engagementsUsed).toBe(7);
});

/** A mentorship of `sessions` weekly sessions at `pricePaise`, on a host who publishes every hour. */
async function mentorship(pricePaise: number, sessions: 4 | 8) {
  const host = await seedHost();
  await publishEveryHour(host, 120);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Quoted mentorship",
      pricePaise,
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: sessions / 4,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: sessions,
    },
  });
  const body = {
    appointmentType: "MENTORSHIP" as const,
    planId: plan.id,
    paymentGateway: "RAZORPAY" as const,
    clientIdempotencyKey: `q-${randomUUID()}`,
    consumerStateCode: "29",
  };
  return { host, body };
}
type Sold = Awaited<ReturnType<typeof mentorship>>;

/** The expert places sessions `from`..`to` of the member's mentorship, metered as the allocator meters them. */
async function place(member: Member, { host }: Sold, from: number, to = from) {
  const { id, appointment } = await prisma.mentorship.findFirstOrThrow({
    where: { requestedById: member.learnerProfileId },
    select: { id: true, appointment: { select: { id: true } } },
  });
  return prisma.$transaction(async (tx) => {
    const sessions = await tx.appointmentOccurrence.createManyAndReturn({
      data: Array.from({ length: to - from + 1 }, (_, i) => from + i).map(
        (ordinal) => ({
          appointmentId: appointment!.id,
          ordinal,
          startsAt: futureAt(6 + ordinal, 10),
          endsAt: new Date(futureAt(6 + ordinal, 10).getTime() + HOUR_MS),
          isTentative: false,
          expertProfileId: host.expertProfileId,
        }),
      ),
      select: { id: true },
    });
    return recordMentorshipAllocationCap(
      tx,
      id,
      member.userId,
      sessions.map((s) => s.id),
    );
  });
}

/** What the member has used of the programme so far. */
const setUsed = (member: Member, used: Prisma.ProgramAssignmentUpdateInput) =>
  prisma.programAssignment.updateMany({
    where: ofOrg(member.orgId),
    data: used,
  });

it("quotes a mentorship by all its sessions at their share of the list price, as allocation charges them", async () => {
  const sold = await mentorship(400_000, 4);
  const member = await seatMember(1, { overageBehavior: "CHARGE_MEMBER" });

  const { marginalPaise } = await quote(member, sold.body);
  await book(member, sold.body);
  await place(member, sold, 1, 4);

  // Three of four sessions over: ₹3,000.00 plus ₹300.00 and its ₹54.00 GST.
  expect(marginalPaise).toBe(335_400);
  expect(await charged(member)).toEqual([335_400]);
});

// ₹12,000.00 for eight sessions: ₹1,500.00 a session before GST.
describe("an organisation-paid mentorship of 8 sessions on a programme that blocks", () => {
  const BLOCK = { overageBehavior: "BLOCK" as const };
  const NO_ROOM = {
    code: "PROGRAM_SESSION_CAP_REACHED",
    message:
      "None of this mentorship's sessions fits your organisation's limit now. Ask your organisation admin to raise the limit, or pay with your own card.",
  };
  const seatUsed = async (cap: number, used: number) => {
    const member = await seatMember(cap, BLOCK);
    await setUsed(member, { engagementsUsed: used });
    return member;
  };
  const poolLeft = async (
    left: number,
    terms: PoolTerms = {},
    seed?: typeof seedInvoicedMember,
  ) => {
    const member = await poolMember(
      { ...BLOCK, creditBudgetPaise: 5_000_000, ...terms },
      seed,
    );
    await setUsed(member, { consumedPaise: 5_000_000 - left });
    return member;
  };

  /** An organisation billed by invoice may book only with a verified domain. */
  const invoicedPoolLeft = async (left: number) => {
    const member = await poolLeft(left, {}, seedInvoicedMember);
    await prisma.orgDomainClaim.create({
      data: {
        organizationId: member.orgId,
        domain: `${randomUUID()}.example.invalid`,
        verificationToken: randomUUID(),
        verifiedAt: new Date(),
      },
    });
    return member;
  };

  it.each([
    ["a seat with all 8 sessions used", () => seatUsed(8, 8)],
    ["an invoiced pool with nothing left", () => invoicedPoolLeft(0)],
    ["a pool with ₹1,499.99 left", () => poolLeft(149_999)],
    [
      "a pool whose price limit a session is ₹1,400.00",
      () => poolLeft(5_000_000, { priceCapPerEngagementPaise: 140_000 }),
    ],
  ])("refuses before anything is written: %s", async (_limit, seed) => {
    const { body } = await mentorship(1_200_000, 8);
    const member = await seed();
    const wallet = async () =>
      (
        await prisma.billingAccount.findFirstOrThrow({
          where: { ownerOrgId: member.orgId },
          select: { walletBalancePaise: true },
        })
      ).walletBalancePaise;
    const before = await wallet();

    expect(await quote(member, body)).toMatchObject({
      fundingRefusal: NO_ROOM,
      willBlock: true,
      marginalPaise: 0,
      sessionsFit: { fit: 0, total: 8, from: null },
    });
    await expect(book(member, body)).rejects.toMatchObject({
      ...NO_ROOM,
      httpStatus: 402,
    });
    expect(await wallet()).toBe(before);
    const mine = { where: { userId: member.userId } };
    expect(await prisma.payment.count(mine)).toBe(0);
    expect(
      await prisma.mentorship.count({
        where: { requestedById: member.learnerProfileId },
      }),
    ).toBe(0);
  });

  it.each([
    ["a seat with 4 of 12 sessions left", () => seatUsed(12, 8)],
    ["a pool with ₹7,000.00 left", () => poolLeft(700_000)],
    ["an invoiced pool with ₹6,000.00 left", () => invoicedPoolLeft(600_000)],
  ])(
    "sells it with the number that fits, and the rest wait: %s",
    async (_limit, seed) => {
      const sold = await mentorship(1_200_000, 8);
      const member = await seed();

      expect(await quote(member, sold.body)).toMatchObject({
        fundingRefusal: null,
        willBlock: false,
        marginalPaise: 0,
        sessionsFit: { fit: 4, total: 8, from: null },
      });
      await book(member, sold.body);
      await place(member, sold, 1, 4);
      await expect(place(member, sold, 5)).rejects.toBeInstanceOf(
        ProgramAssignmentLimitError,
      );
    },
  );

  it("has nothing to warn about when all 8 fit, or the seat is unlimited", async () => {
    const { body } = await mentorship(1_200_000, 8);
    expect(await quote(await seatUsed(8, 0), body)).toMatchObject({
      fundingRefusal: null,
      sessionsFit: { fit: 8, total: 8, from: null },
    });

    const unlimited = await seatUsed(8, 8);
    await prisma.licensedSeatConfig.updateMany({
      where: ofOrg(unlimited.orgId),
      data: { coveredEngagementsPerCycle: null },
    });
    expect(await quote(unlimited, body)).toMatchObject({
      fundingRefusal: null,
      willBlock: false,
      sessionsFit: null,
    });
    await book(unlimited, body);
  });

  it("refuses under the lock when the last session went after the first check", async () => {
    const { body } = await mentorship(1_200_000, 8);
    const member = await seatUsed(8, 7);
    const assignment = await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(member.orgId),
      select: { id: true, programId: true, orgMembershipId: true },
    });
    const account = await prisma.billingAccount.findFirstOrThrow({
      where: { ownerOrgId: member.orgId },
      select: { id: true },
    });
    const locked = () =>
      revalidateInsideLock(body, member.userId, assignment.programId, {
        organizationId: member.orgId,
        callerMembershipId: assignment.orgMembershipId,
        programAssignmentId: assignment.id,
        appointmentType: "MENTORSHIP",
        billingAccountId: account.id,
      });

    await expect(locked()).resolves.toMatchObject({ fundingSource: "LICENSE" });
    await setUsed(member, { engagementsUsed: 8 });
    await expect(locked()).rejects.toMatchObject(NO_ROOM);
  });

  it("keeps the rule a consultation had", async () => {
    const body = await consultation();
    const member = await seatUsed(1, 1);
    expect(await quote(member, body)).toMatchObject({
      fundingRefusal: null,
      willBlock: true,
      sessionsFit: null,
    });
  });
});

const setFunding = (member: Member, fundingSource: FundingSource) =>
  prisma.billingAccount.updateMany({
    where: { ownerOrgId: member.orgId },
    data: { fundingSource, walletBalancePaise: null },
  });

/** A member who pays with their own card, on a seat whose 3 sessions are used up. */
async function selfPayerUsedUp(
  overageBehavior: "BLOCK" | "CHARGE_MEMBER" | "CHARGE_ORG",
) {
  const member = await seatMember(3, {
    overageBehavior,
    overageSurchargeBps: 1_500,
  });
  await setUsed(member, { engagementsUsed: 3 });
  await setFunding(member, "PERSONAL");
  return member;
}

/** The limit stands where it was, nothing was charged past it, and only the booking's own payment exists. */
async function limitUntouched(
  member: Member,
  used = { engagementsUsed: 3, consumedPaise: 0 },
) {
  const { id: programAssignmentId, ...meters } =
    await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(member.orgId),
      select: { id: true, engagementsUsed: true, consumedPaise: true },
    });
  expect(meters).toMatchObject(used);
  expect(await charged(member)).toEqual([]);
  expect(
    await prisma.usageLedgerEntry.count({ where: { programAssignmentId } }),
  ).toBe(0);
  expect(await prisma.payment.count({ where: { userId: member.userId } })).toBe(
    1,
  );
}

const legsOf = async (member: Member) =>
  (
    await prisma.paymentLeg.findMany({
      where: { payment: { userId: member.userId } },
      select: { source: true },
    })
  ).map((leg) => leg.source);

const NOTHING_TO_WARN = {
  applicable: false,
  willBlock: false,
  marginalPaise: 0,
  sessionsFit: null,
  fundingRefusal: null,
};

// ₹12,000.00 for four sessions, on a seat that is used up and adds 15%: ₹3,000.00 a session.
describe("a mentorship the member pays for, booked under the organisation", () => {
  it.each(["BLOCK", "CHARGE_MEMBER", "CHARGE_ORG"] as const)(
    "never counts, blocks or charges for it when their card pays (%s)",
    async (overageBehavior) => {
      const sold = await mentorship(1_200_000, 4);
      const member = await selfPayerUsedUp(overageBehavior);

      expect(await quote(member, sold.body)).toMatchObject(NOTHING_TO_WARN);
      await book(member, sold.body);
      expect(await legsOf(member)).toEqual(["CARD"]);
      // Who paid is what the booking's legs say, not how the organisation pays today.
      await setFunding(member, "LICENSE");
      expect(await place(member, sold, 1, 2)).toBeNull();
      await limitUntouched(member);
    },
  );

  it("never counts one paid partly with the member's referral credit", async () => {
    const sold = await mentorship(1_200_000, 4);
    const member = await selfPayerUsedUp("CHARGE_ORG");
    await prisma.referralCredit.create({
      data: {
        userId: member.userId,
        amountPaise: 2_000_000,
        usedAmountPaise: 0,
        remainingAmountPaise: 2_000_000,
        source: "REFEREE_BONUS",
        state: "VESTED",
        vestedAt: new Date(),
        expiresAt: futureAt(90, 0),
        idempotencyKey: `q-credit:${randomUUID()}`,
      },
    });

    await book(member, { ...sold.body, useReferralCredits: true });
    expect((await legsOf(member)).sort()).toEqual(["CARD", "REFERRAL_CREDIT"]);
    expect(await place(member, sold, 1, 4)).toBeNull();
    await limitUntouched(member);
  });

  it("never counts one that costs nothing", async () => {
    const sold = await mentorship(0, 4);
    const member = await selfPayerUsedUp("BLOCK");

    await book(member, sold.body);
    expect(await legsOf(member)).toEqual([]);
    expect(await place(member, sold, 1, 4)).toBeNull();
    await limitUntouched(member);
  });

  it("gives back no use it never took when its sessions are re-planned or refunded", async () => {
    const sold = await mentorship(1_200_000, 4);
    const member = await selfPayerUsedUp("CHARGE_ORG");
    await book(member, sold.body);
    await place(member, sold, 1, 3);

    await prisma.appointmentOccurrence.updateMany({
      where: { expertProfileId: sold.host.expertProfileId },
      data: { deletedAt: new Date() },
    });
    await place(member, sold, 4);
    const payment = await prisma.payment.findFirstOrThrow({
      where: { userId: member.userId, parentPaymentId: null },
      select: { id: true },
    });
    const reversal = await prisma.$transaction((tx) =>
      reverseBookingUtilization(tx, { paymentId: payment.id }),
    );
    expect(reversal.reversed).toBe(false);
    await limitUntouched(member);
  });
});

describe("a consultation, webinar or class the member pays for, booked under the organisation", () => {
  const BOOKINGS: [string, () => Promise<CheckoutBody>, number][] = [
    ["a consultation", consultation, 1],
    [
      "a webinar",
      async () =>
        seatCheckoutInput(
          await seedWebinar({ capacity: 20, price: 200_000 }),
          `q-${randomUUID()}`,
        ),
      1,
    ],
    ["a class of seven sessions", lateClassSeat, 7],
  ];
  const CASES = BOOKINGS.flatMap(([name, seed, sessions]) =>
    (["BLOCK", "CHARGE_MEMBER", "CHARGE_ORG"] as const).map(
      (behavior) => [name, behavior, seed, sessions] as const,
    ),
  );
  /** What the organisation's report counts for its programme in the last months. */
  const reported = async (member: Member) => {
    const report = await getOrgAnalytics(member.orgId);
    return {
      program: report?.programBreakdown[0]?.engagementsUsed,
      months: report?.monthlySeries.reduce((n, m) => n + m.engagementsCount, 0),
    };
  };

  it.each(CASES)(
    "%s is sold past the limit, uses none of it and gives none back (%s)",
    async (_name, behavior, seed, sessions) => {
      const body = await seed();
      const member = await selfPayerUsedUp(behavior);

      expect(await quote(member, body)).toMatchObject(NOTHING_TO_WARN);
      await book(member, body);
      expect(await legsOf(member)).toEqual(["CARD"]);
      await limitUntouched(member);
      // The report of what people booked still counts it.
      expect(await reported(member)).toEqual({
        program: sessions,
        months: sessions,
      });

      const { id: paymentId } = await prisma.payment.findFirstOrThrow({
        where: { userId: member.userId },
        select: { id: true },
      });
      expect(
        await cancelPendingCheckout({ paymentId, userId: member.userId }),
      ).toMatchObject({ ok: true });
      await limitUntouched(member);
      expect(await reported(member)).toEqual({ program: 0, months: 0 });
    },
  );

  it("closes its row in the report when the refund covers the booking, and keeps it on a part refund of a class", async () => {
    const member = await selfPayerUsedUp("BLOCK");
    await book(member, await lateClassSeat());
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({
      where: { userId: member.userId },
      select: { id: true },
    });
    const refund = (refundAmountPaise: number) =>
      prisma.$transaction((tx) =>
        reverseBookingUtilization(tx, {
          paymentId,
          refundRatio: { refundAmountPaise, paymentAmountPaise: 826_000 },
        }),
      );

    expect(await refund(413_000)).toMatchObject({ engagementsReversed: 0 });
    expect(await reported(member)).toEqual({ program: 7, months: 7 });
    expect(await refund(826_000)).toMatchObject({ engagementsReversed: 0 });
    expect(await reported(member)).toEqual({ program: 0, months: 0 });
    await limitUntouched(member);
  });

  it("uses none of a pool of money, nor is it stopped by the most a session can cost", async () => {
    const body = await consultation();
    const member = await poolMember({
      overageBehavior: "BLOCK",
      creditBudgetPaise: 136_000,
      priceCapPerEngagementPaise: 100_000,
    });
    await setFunding(member, "PERSONAL");

    expect(await quote(member, body)).toMatchObject(NOTHING_TO_WARN);
    await book(member, body);
    await limitUntouched(member, { engagementsUsed: 0, consumedPaise: 0 });
  });

  it("is on no list of what the limit was used for, and names no program that paid for it", async () => {
    const member = await seatMember(3, { overageBehavior: "BLOCK" });
    await setFunding(member, "PERSONAL");
    const seen = async () => {
      const [{ id: orgMembershipId }, { appointmentId }] = await Promise.all([
        prisma.orgMembership.findFirstOrThrow({
          where: { userId: member.userId, organizationId: member.orgId },
          select: { id: true },
        }),
        prisma.payment.findFirstOrThrow({
          where: { userId: member.userId },
          orderBy: { createdAt: "desc" },
          select: { appointmentId: true },
        }),
      ]);
      const mine = await getMyProgramData({
        orgId: member.orgId,
        orgMembershipId,
        userId: member.userId,
      });
      return {
        counted: mine.utilizations.length,
        paidBy: await readBookingProgram(member.orgId, appointmentId!),
      };
    };

    await book(member, await consultation());
    expect(await seen()).toEqual({ counted: 0, paidBy: null });

    await setFunding(member, "LICENSE");
    await book(member, {
      ...(await consultation()),
      startsAt: futureAt(7, 10).toISOString(),
      endsAt: new Date(futureAt(7, 10).getTime() + HOUR_MS).toISOString(),
    });
    expect(await seen()).toEqual({ counted: 1, paidBy: "Seat" });
  });
});

// ₹12,000.00 for eight sessions on a seat that blocks, whose period ends in 30 days.
describe("a mentorship that starts in a later period of the programme", () => {
  const DAY_MS = 24 * HOUR_MS;
  const inDays = (days: number) => new Date(Date.now() + days * DAY_MS);
  const TODAY_FULL = {
    code: "PROGRAM_SESSION_CAP_REACHED",
    message:
      "None of this mentorship's sessions fits your organisation's limit now. Ask your organisation admin to raise the limit, or pay with your own card.",
  };

  /** A seat with all of `cap` used in today's period, on a contract with these terms. */
  const usedUpToday = async (
    cap: number,
    contract: Prisma.ContractUpdateManyMutationInput = { autoRenew: true },
  ) => {
    const member = await seatMember(cap, { overageBehavior: "BLOCK" });
    await setUsed(member, { engagementsUsed: cap });
    await prisma.contract.updateMany({
      where: { organizationId: member.orgId },
      data: contract,
    });
    const { periodEnd } = await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(member.orgId),
      select: { periodEnd: true },
    });
    return { member, periodEnd };
  };
  const startingOn = async (start: Date) => {
    const sold = await mentorship(1_200_000, 8);
    return {
      ...sold,
      body: { ...sold.body, schedulingPeriodStartsAt: start.toISOString() },
    };
  };

  it("is sold when that period is fresh, though today's limit is used up, and is still metered when placed", async () => {
    const { member, periodEnd } = await usedUpToday(8);
    const sold = await startingOn(inDays(40));

    expect(await quote(member, sold.body)).toMatchObject({
      fundingRefusal: null,
      willBlock: false,
      sessionsFit: { fit: 8, total: 8, from: periodEnd.toISOString() },
    });
    await book(member, sold.body);
    // Placed today, a session still counts in today's period, which is full.
    await expect(place(member, sold, 1)).rejects.toBeInstanceOf(
      ProgramAssignmentLimitError,
    );
  });

  it("belongs to the next period when it starts at the moment that one begins", async () => {
    const { member, periodEnd } = await usedUpToday(4);
    const { body } = await startingOn(periodEnd);

    expect(await quote(member, body)).toMatchObject({
      fundingRefusal: null,
      willExceedCap: true,
      sessionsFit: { fit: 4, total: 8, from: periodEnd.toISOString() },
    });
    await book(member, body);
  });

  it("is refused when it starts in today's period, on either side of the lock", async () => {
    const { member, periodEnd } = await usedUpToday(8);
    const { body } = await startingOn(new Date(periodEnd.getTime() - 1));

    expect(await quote(member, body)).toMatchObject({
      fundingRefusal: TODAY_FULL,
      sessionsFit: { fit: 0, total: 8, from: null },
    });
    await expect(book(member, body)).rejects.toMatchObject(TODAY_FULL);
  });

  it("names the period it starts in, two periods ahead", async () => {
    const { member, periodEnd } = await usedUpToday(8);
    const { sessionsFit } = await quote(
      member,
      (await startingOn(inDays(75))).body,
    );
    const from = Date.parse(sessionsFit?.from ?? "");
    expect(from).toBeGreaterThan(periodEnd.getTime() + 27 * DAY_MS);
    expect(from).toBeLessThan(inDays(75).getTime());
  });

  it("is judged by the renewed plan's end when it is a renewal", async () => {
    const { member, periodEnd } = await usedUpToday(8);
    const { host, body } = await mentorship(1_200_000, 8);
    const { id: renewsMentorshipId } = await prisma.mentorship.create({
      data: {
        mentorshipPlanId: body.planId,
        requestedById: member.learnerProfileId,
        status: "APPROVED",
        schedulingPeriodStartsAt: inDays(5),
        schedulingPeriodEndsAt: inDays(12),
        planEndsAt: inDays(33),
        sessionsTotal: 8,
      },
      select: { id: true },
    });
    const appointment = await prisma.appointment.create({
      data: { appointmentType: "MENTORSHIP", mentorshipId: renewsMentorshipId },
      select: { id: true },
    });
    await prisma.appointmentOccurrence.createMany({
      data: Array.from({ length: 8 }, (_, i) => ({
        appointmentId: appointment.id,
        ordinal: i + 1,
        startsAt: futureAt(6 + i, 14),
        endsAt: new Date(futureAt(6 + i, 14).getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
      })),
    });
    const renewal = { ...body, renewsMentorshipId };

    expect(await quote(member, renewal)).toMatchObject({
      fundingRefusal: null,
      sessionsFit: { fit: 8, total: 8, from: periodEnd.toISOString() },
    });
    await book(member, renewal);
    // Another learner's plan moves nobody's start.
    const stranger = (await usedUpToday(8)).member;
    expect((await quote(stranger, renewal)).fundingRefusal).toEqual(TODAY_FULL);
  });

  it("is judged by the use of a place already given for that period", async () => {
    const { member } = await usedUpToday(8);
    const today = await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(member.orgId),
      select: { programId: true, orgMembershipId: true, periodEnd: true },
    });
    const later = await prisma.programAssignment.create({
      data: {
        programId: today.programId,
        orgMembershipId: today.orgMembershipId,
        periodStart: new Date("2100-01-01T00:00:00+05:30"),
        periodEnd: new Date("2100-02-01T00:00:00+05:30"),
        engagementsUsed: 8,
      },
      select: { id: true },
    });
    const { body } = await startingOn(inDays(40));
    expect((await quote(member, body)).fundingRefusal).toBeNull();

    await prisma.programAssignment.update({
      where: { id: later.id },
      data: { periodStart: today.periodEnd, periodEnd: inDays(60) },
    });
    const refused = {
      code: TODAY_FULL.code,
      message: expect.stringMatching(
        /^None of this mentorship's sessions fits your organisation's limit for the period that starts on \d{1,2} [A-Z][a-z]+ \d{4}\. Ask your organisation admin to raise the limit, or pay with your own card\.$/,
      ),
    };
    expect((await quote(member, body)).fundingRefusal).toEqual(refused);
    await expect(book(member, body)).rejects.toMatchObject(refused);

    // On another programme, which charges past its limit, that place takes it.
    const { contractId } = await prisma.program.findUniqueOrThrow({
      where: { id: today.programId },
      select: { contractId: true },
    });
    const { id: programId } = await prisma.program.create({
      data: {
        contractId,
        type: "LICENSED_SEAT",
        name: "Charging seat",
        coveredPlanTypes: [],
        licensedSeatConfig: {
          create: {
            ratePerSeatPaise: 0,
            cycle: "MONTHLY",
            coveredEngagementsPerCycle: 8,
            overageBehavior: "CHARGE_ORG",
          },
        },
      },
      select: { id: true },
    });
    await prisma.programAssignment.update({
      where: { id: later.id },
      data: { programId, engagementsUsed: 0 },
    });
    expect(await quote(member, body)).toMatchObject({
      fundingRefusal: null,
      willBlock: false,
      sessionsFit: null,
      programName: "Charging seat",
    });
    await book(member, body);
  });

  it.each([
    ["does not renew", { autoRenew: false }],
    [
      "ends inside the next period",
      { autoRenew: true, effectiveTo: inDays(45) },
    ],
  ])(
    "is judged by today's limit when no later period will come: a contract that %s",
    async (_terms, contract) => {
      const { member } = await usedUpToday(8, contract);
      const { body } = await startingOn(inDays(40));
      expect((await quote(member, body)).fundingRefusal).toEqual(TODAY_FULL);
      await expect(book(member, body)).rejects.toMatchObject(TODAY_FULL);
    },
  );

  it("is sold when the contract renews itself as the period ends", async () => {
    const { member, periodEnd } = await usedUpToday(8);
    await prisma.contract.updateMany({
      where: { organizationId: member.orgId },
      data: {
        effectiveFrom: new Date(periodEnd.getTime() - 365 * DAY_MS),
        effectiveTo: periodEnd,
      },
    });
    const { body } = await startingOn(inDays(40));
    expect((await quote(member, body)).fundingRefusal).toBeNull();
    await book(member, body);
  });
});
