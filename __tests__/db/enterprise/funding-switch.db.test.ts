/**
 * Changing how an organisation pays, on real Postgres: which changes an owner or
 * finance may make, every open item that refuses one, and a booking, a top-up or
 * a second change arriving at the same moment. Nothing owed is left behind.
 */
import { randomUUID } from "node:crypto";
import type { FundingSource, OrgRole, Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../booking/harness-cancel-route";

import { DELETE as closeOrg } from "../../../app/api/organizations/[orgId]/route";
import { GET as options } from "../../../app/api/organizations/[orgId]/billing-account/funding-source/route";
import { PATCH as platformAccount } from "../../../app/api/admin/organizations/[orgId]/billing-account/route";
import { PATCH } from "../../../app/api/organizations/[orgId]/billing-account/route";
import { POST as topUp } from "../../../app/api/organizations/[orgId]/billing-account/wallet/top-ups/route";
import { POST as createContract } from "../../../app/api/organizations/[orgId]/contracts/route";
import { GET as paidByMembers } from "../../../app/api/organizations/[orgId]/reimbursements/route";
import { toPlain } from "../../../lib/data/serialize";
import { AUDIT_ACTIONS } from "../../../lib/enterprise/audit-actions";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { handleCheckout } from "../../../lib/payments/checkout";
import { freezeWalletSpend } from "../../../lib/payments/wallet-freeze";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, seedHost } from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "../booking/harness-host";
import {
  seedInvoicedMember,
  seedWalletMember,
} from "../booking/harness-overage";
import { waitForLockWaiters } from "../seed";
import { signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";
import {
  addMember,
  daysFromNow,
  jsonRequest,
  seedSponsorOrg,
  signIn,
  type SponsorOrg,
} from "./harness-sponsor";

/** What the booking under test runs just before and just after it reads how the organisation pays. */
const mockPause = vi.hoisted(() => ({
  before: null as null | (() => Promise<void>),
  after: null as null | (() => Promise<void>),
}));
vi.mock("../../../lib/enterprise/funding-switch", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/enterprise/funding-switch")
  >("../../../lib/enterprise/funding-switch");
  const once = async (at: "before" | "after") => {
    const hook = mockPause[at];
    mockPause[at] = null;
    if (hook) await hook();
  };
  return {
    ...actual,
    assertFundingSourceHeld: async (
      ...args: Parameters<typeof actual.assertFundingSourceHeld>
    ) => {
      await once("before");
      await actual.assertFundingSourceHeld(...args);
      await once("after");
    },
    holdFundingSource: async (
      ...args: Parameters<typeof actual.holdFundingSource>
    ) => {
      await once("before");
      const held = await actual.holdFundingSource(...args);
      await once("after");
      return held;
    },
  };
});
vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
// The platform door reads the request's headers to confirm the operator.
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  createRazorpayOrder: vi.fn(async () => ({ id: `order_${randomUUID()}` })),
}));
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/novu/org-workflows", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

runAsRegisteredPlatform();
beforeEach(() => {
  mockPause.before = null;
  mockPause.after = null;
});

/** A ₹1,500 session with 18% GST. */
const PRICE_WITH_GST = 177_000;

type Account = { orgId: string; billingAccountId: string };
const at = ({ orgId }: Account) => ({ params: Promise.resolve({ orgId }) });

const change = (org: Account, to: FundingSource, from?: FundingSource) =>
  PATCH(
    jsonRequest("PATCH", {
      fundingSource: to,
      ...(from && { currentFundingSource: from }),
    }),
    at(org),
  );

/** A licence is the platform's to set up: its door, then the same person signed in again. */
async function toLicence(org: Account) {
  const asker = signedIn.current;
  await signInAs("ADMIN");
  const res = await platformAccount(
    jsonRequest("PATCH", {
      licence: { model: "FLAT_FEE", cycle: "ANNUAL", feePaise: 1_000_000 },
      reason: "Licence agreed",
    }),
    at(org),
  );
  signedIn.current = asker;
  return res;
}

const account = async (org: Account) =>
  toPlain(
    await prisma.billingAccount.findUniqueOrThrow({
      where: { id: org.billingAccountId },
      select: { fundingSource: true, walletBalancePaise: true },
    }),
  );

const switches = (org: Account) =>
  prisma.orgAuditLog.findMany({
    where: {
      organizationId: org.orgId,
      action: AUDIT_ACTIONS.INVOICE.FUNDING_SOURCE_CHANGED,
    },
    select: { actorOrgMembershipId: true, category: true, details: true },
  });

async function sponsor(
  fundingSource: FundingSource,
  data: Prisma.BillingAccountUpdateInput = {},
): Promise<SponsorOrg> {
  const org = await seedSponsorOrg();
  await prisma.billingAccount.update({
    where: { id: org.billingAccountId },
    data: {
      fundingSource,
      ...(fundingSource === "WALLET" && { walletBalancePaise: BigInt(0) }),
      ...data,
    },
  });
  return org;
}

const invoice = (
  org: Account,
  status: "DRAFT" | "ISSUED" | "OVERDUE" | "PAID",
  data: Partial<Prisma.OrganizationInvoiceUncheckedCreateInput> = {},
) =>
  prisma.organizationInvoice.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      invoiceNumber: `DB-${randomUUID().slice(0, 8)}`,
      status,
      subtotalPaise: BigInt(10_000),
      totalPaise: BigInt(10_000),
      dueDate: daysFromNow(30),
      ...data,
    },
    select: { id: true },
  });

/** A booking the organisation paid for on `source`; the payment row carries the leg alone. */
async function paidBooking(
  org: Account,
  userId: string,
  source: "WALLET" | "INVOICE_ACCRUAL" | "CARD",
  data: Partial<Prisma.PaymentUncheckedCreateInput> = {},
) {
  return prisma.payment.create({
    data: {
      amountPaise: BigInt(50_000),
      originalAmountPaise: BigInt(50_000),
      paymentMethod: "CARD",
      paymentIntent: `db-${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      gstRegime: "REGISTERED",
      userId,
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      legs: { create: { source, amountPaise: BigInt(50_000) } },
      ...data,
    },
    select: { id: true },
  });
}

const contract = (
  org: Account,
  status: "DRAFT" | "ACTIVE" | "TERMINATED",
  licence?: { from: Date; endsAt?: Date },
) =>
  prisma.contract.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      status,
      effectiveFrom: daysFromNow(-60),
      ...(licence && {
        subscription: {
          create: {
            billingAccountId: org.billingAccountId,
            model: "FLAT_FEE",
            cycle: "ANNUAL",
            flatFeePaise: BigInt(1_000_000),
            currentCycleStart: licence.from,
            currentCycleEnd: daysFromNow(300),
            nextInvoiceAt: daysFromNow(300),
            startsAt: daysFromNow(-60),
            endsAt: licence.endsAt,
          },
        },
      }),
    },
    select: { id: true },
  });

/** Refused naming exactly `codes`, with nothing written; the options route names the same, and never offers a licence. */
async function expectRefused(org: Account, to: FundingSource, codes: string[]) {
  const before = await account(org);
  const shown = await (await options(jsonRequest("GET"), at(org))).json();
  const offered = shown.options.find((o: { to: string }) => o.to === to);
  expect(offered?.blockers.map((b: { code: string }) => b.code)).toEqual(
    to === "LICENSE" ? undefined : codes,
  );

  const res = await (to === "LICENSE" ? toLicence(org) : change(org, to));
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(409);
  expect(body.code).toBe(codes[0]);
  expect(body.blockers.map((b: { code: string }) => b.code)).toEqual(codes);
  expect(await account(org)).toEqual(before);
  expect(await switches(org)).toEqual([]);
}

async function expectChanged(
  org: Account,
  from: FundingSource,
  to: FundingSource,
) {
  const res = await (to === "LICENSE" ? toLicence(org) : change(org, to, from));
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  expect((await account(org)).fundingSource).toBe(to);
  expect(await switches(org)).toEqual([
    expect.objectContaining({ category: "INVOICE", details: { from, to } }),
  ]);
}

describe("allowed, once nothing is open", () => {
  it.each<[FundingSource, FundingSource]>([
    ["INVOICE", "WALLET"],
    ["INVOICE", "PERSONAL"],
    ["INVOICE", "LICENSE"],
    ["WALLET", "PERSONAL"],
    ["WALLET", "LICENSE"],
    ["PERSONAL", "WALLET"],
    ["PERSONAL", "LICENSE"],
    ["LICENSE", "WALLET"],
    ["LICENSE", "PERSONAL"],
  ])("%s to %s, with one audit row", async (from, to) => {
    await expectChanged(await sponsor(from), from, to);
  });

  it("by finance too; a wallet opens at zero, and programs carry on", async () => {
    const org = await sponsor("INVOICE");
    await contract(org, "ACTIVE");
    await invoice(org, "PAID");
    const finance = await addMember(org.orgId, "BILLING_ADMIN");
    signIn(finance.userId);

    await expectChanged(org, "INVOICE", "WALLET");

    expect(Number((await account(org)).walletBalancePaise)).toBe(0);
    expect((await switches(org))[0].actorOrgMembershipId).toBe(
      finance.membershipId,
    );
  });
});

describe("refused by who is asking", () => {
  it.each<OrgRole>(["MAINTAINER", "MANAGER", "SUPPORT", "MEMBER"])(
    "a %s changes nothing and is shown no options",
    async (role) => {
      const org = await sponsor("WALLET");
      signIn((await addMember(org.orgId, role)).userId);

      expect((await change(org, "PERSONAL")).status).toBe(403);
      expect((await options(jsonRequest("GET"), at(org))).status).toBe(403);
      expect((await account(org)).fundingSource).toBe("WALLET");
      expect(await switches(org)).toEqual([]);
    },
  );

  it.each<FundingSource>(["WALLET", "PERSONAL", "LICENSE"])(
    "only Familiarise moves %s to monthly invoice, even for the owner",
    async (from) => {
      const org = await sponsor(from);
      const res = await change(org, "INVOICE");
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("INVOICE_FUNDING_PLATFORM_ONLY");
      const shown = await (await options(jsonRequest("GET"), at(org))).json();
      expect(shown.options.map((o: { to: string }) => o.to)).not.toContain(
        "INVOICE",
      );
    },
  );
});

describe("leaving monthly invoice", () => {
  it.each(["ISSUED", "OVERDUE"] as const)(
    "waits for an %s invoice, at what it still owes",
    async (status) => {
      const org = await sponsor("INVOICE");
      await invoice(org, status);
      await expectRefused(org, "WALLET", ["INVOICE_UNPAID"]);
    },
  );

  it("waits for a draft, bookings on no invoice, and extra sessions", async () => {
    const org = await sponsor("INVOICE");
    const learner = await addMember(org.orgId, "MEMBER");
    await invoice(org, "DRAFT");
    const booking = await paidBooking(org, learner.userId, "INVOICE_ACCRUAL");
    const { id: contractId } = await contract(org, "ACTIVE");
    const program = await prisma.program.create({
      data: {
        contractId,
        type: "CREDIT_POOL",
        name: "Pool",
        creditPoolConfig: {
          create: { cycle: "MONTHLY", creditBudgetPaise: 100_000 },
        },
      },
    });
    const place = await prisma.programAssignment.create({
      data: {
        programId: program.id,
        orgMembershipId: learner.membershipId,
        periodStart: daysFromNow(-5),
        periodEnd: daysFromNow(25),
      },
    });
    const use = await prisma.bookingUtilization.create({
      data: {
        programAssignmentId: place.id,
        paymentId: booking.id,
        priceAtBookingPaise: 50_000,
        wasOverage: true,
      },
    });
    await prisma.overageEvent.create({
      data: {
        programAssignmentId: place.id,
        bookingUtilizationId: use.id,
        overageBehavior: "CHARGE_ORG",
        marginalPaise: BigInt(1_000),
        chargeStatus: "PENDING",
        paymentId: booking.id,
      },
    });
    await expectRefused(org, "WALLET", [
      "INVOICE_DRAFT",
      "CHARGES_NOT_INVOICED",
      "EXTRA_SESSIONS_OPEN",
    ]);
  });

  it("is not held up by a booking refunded in full before it was invoiced", async () => {
    const org = await sponsor("INVOICE");
    const learner = await addMember(org.orgId, "MEMBER");
    const booking = await paidBooking(org, learner.userId, "INVOICE_ACCRUAL");
    await prisma.paymentLeg.create({
      data: {
        paymentId: booking.id,
        source: "INVOICE_ACCRUAL_REVERSAL",
        amountPaise: BigInt(-50_000),
      },
    });
    await expectChanged(org, "INVOICE", "WALLET");
  });
});

describe("leaving the wallet", () => {
  it("waits for the money in it", async () => {
    const org = await sponsor("WALLET", { walletBalancePaise: BigInt(1) });
    await expectRefused(org, "PERSONAL", ["WALLET_BALANCE_NOT_EMPTY"]);
  });

  it.each([
    ["being paid", { status: "PENDING", gatewayOrderId: true }],
    ["whose order is being made", { status: "PENDING", minting: true }],
    ["taken by the bank and not added", { status: "FAILED", captured: true }],
  ] as const)("waits for a top-up %s", async (_label, row) => {
    const org = await sponsor("WALLET");
    await prisma.walletTopUp.create({
      data: {
        billingAccountId: org.billingAccountId,
        clientIdempotencyKey: randomUUID(),
        amountPaise: BigInt(20_000),
        status: row.status,
        ...("gatewayOrderId" in row && {
          gatewayOrderId: `order_${randomUUID()}`,
        }),
        ...("minting" in row && { orderMintClaimedAt: new Date() }),
        ...("captured" in row && { capturedAt: new Date() }),
      },
    });
    await expectRefused(org, "PERSONAL", ["WALLET_TOP_UP_PENDING"]);
  });

  it("does not wait for a top-up that was added, given up or sent back", async () => {
    const org = await sponsor("WALLET");
    const rows: Partial<Prisma.WalletTopUpUncheckedCreateInput>[] = [
      { status: "CONFIRMED", capturedAt: new Date() },
      { status: "FAILED" },
      {
        status: "FAILED",
        capturedAt: new Date(),
        captureRefundedAt: new Date(),
      },
    ];
    for (const row of rows) {
      await prisma.walletTopUp.create({
        data: {
          billingAccountId: org.billingAccountId,
          clientIdempotencyKey: randomUUID(),
          gatewayOrderId: `order_${randomUUID()}`,
          amountPaise: BigInt(20_000),
          ...row,
        },
      });
    }
    await expectChanged(org, "WALLET", "PERSONAL");
  });

  it("waits for a refund on its way back and for a balance check", async () => {
    const org = await sponsor("WALLET");
    const learner = await addMember(org.orgId, "MEMBER");
    const booking = await paidBooking(org, learner.userId, "WALLET");
    await prisma.refund.create({
      data: {
        paymentId: booking.id,
        amountPaise: BigInt(50_000),
        status: "PENDING",
        refundId: `pending_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    await freezeWalletSpend({
      billingAccountId: org.billingAccountId,
      reason: "database tier",
    });
    await expectRefused(org, "LICENSE", [
      "WALLET_REFUND_PENDING",
      "WALLET_FROZEN",
    ]);
  });
});

describe("a licence", () => {
  it.each(["DRAFT", "ACTIVE"] as const)(
    "is not left while its contract is %s",
    async (status) => {
      const org = await sponsor("LICENSE");
      await contract(org, status, { from: daysFromNow(-60) });
      await expectRefused(org, "WALLET", ["LICENCE_IN_FORCE"]);
    },
  );

  it("is left once its last period is on a paid invoice", async () => {
    const org = await sponsor("LICENSE");
    const from = daysFromNow(-60);
    const { id: contractId } = await contract(org, "TERMINATED", {
      from,
      endsAt: daysFromNow(-1),
    });
    await expectRefused(org, "WALLET", ["LICENCE_PERIOD_NOT_INVOICED"]);

    await invoice(org, "PAID", { contractId, billingCycleStart: from });
    await expectChanged(org, "LICENSE", "WALLET");
  });

  it.each(["DRAFT", "ACTIVE"] as const)(
    "is not taken up over a %s contract with no fee, which would make its sessions free",
    async (status) => {
      const org = await sponsor("WALLET");
      await contract(org, status);
      await expectRefused(org, "LICENSE", ["CONTRACT_OPEN"]);
    },
  );

  it("is not taken up again over an earlier one's days not yet invoiced", async () => {
    const org = await sponsor("PERSONAL");
    await contract(org, "TERMINATED", {
      from: daysFromNow(-60),
      endsAt: daysFromNow(-1),
    });
    const res = await toLicence(org);
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("LICENCE_DAYS_NOT_INVOICED");
    expect((await account(org)).fundingSource).toBe("PERSONAL");
  });

  it("a contract being created meanwhile is refused, not saved without a fee", async () => {
    const org = await sponsor("WALLET");
    mockPause.before = async () => {
      expect((await toLicence(org)).status).toBe(200);
    };
    const res = await createContract(
      jsonRequest("POST", {
        billingAccountId: org.billingAccountId,
        status: "ACTIVE",
        effectiveFrom: new Date().toISOString(),
        paymentTermsDays: 30,
      }),
      at(org),
    );
    expect(await res.json()).toMatchObject({ code: "FUNDING_SOURCE_CHANGED" });
    expect(res.status).toBe(409);
    // Only the licence's own contract, which carries its fee.
    expect(
      await prisma.contract.findMany({
        where: { organizationId: org.orgId },
        select: { subscription: { select: { model: true } } },
      }),
    ).toEqual([{ subscription: { model: "FLAT_FEE" } }]);
  });
});

describe("at the same moment", () => {
  it("of two changes, one is made and the other is told", async () => {
    const org = await sponsor("INVOICE");
    const answers = await Promise.all([
      change(org, "WALLET", "INVOICE"),
      change(org, "PERSONAL", "INVOICE"),
    ]);
    expect(answers.map((r) => r.status).sort((a, b) => a - b)).toEqual([
      200, 409,
    ]);
    const loser = answers.find((r) => r.status === 409);
    expect(await loser?.json()).toMatchObject({
      code: "BILLING_ACCOUNT_CONFLICT",
    });
    expect(await switches(org)).toHaveLength(1);
  });

  it("a change that finds another way of paying than the page showed is refused", async () => {
    const org = await sponsor("PERSONAL");
    const res = await change(org, "WALLET", "INVOICE");
    expect((await res.json()).code).toBe("BILLING_ACCOUNT_CONFLICT");
    expect((await account(org)).fundingSource).toBe("PERSONAL");
  });

  /** A member of `org` books a ₹1,500 session on the organisation. */
  async function booker(
    seed: (userId: string) => Promise<Account>,
  ): Promise<{ org: Account; book: () => Promise<unknown>; userId: string }> {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await seedConsultationPlan(host, "Raced consultation");
    await prisma.consultationPlan.update({
      where: { id: plan.id },
      data: { pricePaise: BigInt(150_000) },
    });
    const buyer = await seedBuyer();
    const org = await seed(buyer.userId);
    await prisma.organizationTaxInfo.create({
      data: { organizationId: org.orgId, gstStateCode: "29" },
    });
    await prisma.orgDomainClaim.create({
      data: {
        organizationId: org.orgId,
        domain: `${randomUUID()}.example.invalid`,
        verificationToken: randomUUID(),
        verifiedAt: new Date(),
      },
    });
    signIn((await addMember(org.orgId, "OWNER")).userId);
    return {
      org,
      userId: buyer.userId,
      book: () =>
        handleCheckout(
          {
            ...consultationCheckout(
              plan.id,
              futureAt(5, 9),
              `raced-${randomUUID()}`,
            ),
            organizationId: org.orgId,
          },
          buyer.userId,
        ),
    };
  }

  it("a booking already being saved is waited for, then keeps the invoice in place", async () => {
    const { org, book } = await booker(seedInvoicedMember);
    let raced: Promise<Response> | undefined;
    mockPause.after = async () => {
      raced = change(org, "WALLET");
      await waitForLockWaiters(1);
    };

    await book();

    const res = await raced;
    expect(await res?.json()).toMatchObject({
      blockers: [{ code: "CHARGES_NOT_INVOICED" }],
    });
    expect((await account(org)).fundingSource).toBe("INVOICE");
    // The charge is still billed in full.
    const billed = await rollupOrgInvoiceAccruals({
      organizationId: org.orgId,
    });
    expect(billed.totalPaise).toBe(PRICE_WITH_GST);
  });

  it("a booking that reaches the save after the change is refused and charges nobody", async () => {
    const { org, book, userId } = await booker(seedInvoicedMember);
    mockPause.before = async () => {
      expect((await change(org, "WALLET")).status).toBe(200);
    };

    await expect(book()).rejects.toMatchObject({ code: "ORG_CANNOT_SPONSOR" });

    expect(await prisma.payment.count({ where: { userId } })).toBe(0);
    expect((await account(org)).fundingSource).toBe("WALLET");
  });

  /** Only the platform may set or lift a limit; an owner may lower one. */
  async function setLimit(org: Account, creditLimitPaise: number | null) {
    const asker = signedIn.current;
    await signInAs("ADMIN");
    const res = await platformAccount(
      jsonRequest("PATCH", { creditLimitPaise, reason: "Limit agreed" }),
      at(org),
    );
    signedIn.current = asker;
    return res;
  }

  it.each([
    ["set where there was none", null],
    ["lowered", 1_000_000],
  ])(
    "a credit limit %s just before a booking is saved refuses it, naming the new limit",
    async (_, before) => {
      const { org, book, userId } = await booker(seedInvoicedMember);
      expect((await setLimit(org, before)).status).toBe(200);
      mockPause.before = async () => {
        expect((await setLimit(org, 100_000)).status).toBe(200);
      };

      await expect(book()).rejects.toMatchObject({
        code: "ORG_CREDIT_LIMIT_REACHED",
        message: expect.stringContaining("₹1,000"),
      });

      expect(await prisma.payment.count({ where: { userId } })).toBe(0);
    },
  );

  it("a credit limit raised just before a booking is saved lets it through", async () => {
    const { org, book, userId } = await booker(seedInvoicedMember);
    expect((await setLimit(org, 100_000)).status).toBe(200);
    mockPause.before = async () => {
      expect((await setLimit(org, PRICE_WITH_GST)).status).toBe(200);
    };

    await book();

    expect(await prisma.payment.count({ where: { userId } })).toBe(1);
  });

  it("a credit limit lowered while a booking is being saved waits for it", async () => {
    const { org, book, userId } = await booker(seedInvoicedMember);
    expect((await setLimit(org, 1_000_000)).status).toBe(200);
    let raced: Promise<Response> | undefined;
    mockPause.after = async () => {
      raced = PATCH(
        jsonRequest("PATCH", { creditLimitPaise: PRICE_WITH_GST }),
        at(org),
      );
      await waitForLockWaiters(1);
    };

    await book();

    expect((await raced)?.status).toBe(200);
    expect(await prisma.payment.count({ where: { userId } })).toBe(1);
  });

  it("a wallet booking spends the last of the wallet, and the change then waits for the session", async () => {
    const { org, book, userId } = await booker((id) =>
      seedWalletMember(id, PRICE_WITH_GST),
    );
    let raced: Promise<Response> | undefined;
    mockPause.after = async () => {
      raced = change(org, "PERSONAL");
      expect((await (await raced).json()).code).toBe(
        "WALLET_BALANCE_NOT_EMPTY",
      );
    };

    await book();

    const paid = await prisma.payment.findFirstOrThrow({ where: { userId } });
    expect((await account(org)).walletBalancePaise).toBe(0);
    await expectRefused(org, "PERSONAL", ["WALLET_SESSIONS_AHEAD"]);
    expect(Number(paid.amountPaise)).toBe(PRICE_WITH_GST);

    // Once it has been given, nothing can come back.
    await prisma.appointmentOccurrence.updateMany({
      where: { appointmentId: paid.appointmentId ?? "" },
      data: { completionStatus: "COMPLETED" },
    });
    await prisma.consultation.updateMany({
      where: { appointment: { id: paid.appointmentId ?? "" } },
      data: { status: "COMPLETED" },
    });
    await expectChanged(org, "WALLET", "PERSONAL");
  });

  const pay = (org: Account) =>
    topUp(
      jsonRequest("POST", {
        amountPaise: 50_000,
        clientIdempotencyKey: randomUUID(),
      }),
      at(org),
    );

  it("a top-up already being started is waited for, then keeps the wallet in place", async () => {
    const org = await sponsor("WALLET");
    let raced: Promise<Response> | undefined;
    mockPause.after = async () => {
      raced = change(org, "PERSONAL");
      await waitForLockWaiters(1);
    };

    expect((await pay(org)).status).toBe(201);

    expect((await (await raced)?.json())?.code).toBe("WALLET_TOP_UP_PENDING");
    expect((await account(org)).fundingSource).toBe("WALLET");
  });

  it("a top-up that starts after the change is refused before any order is made", async () => {
    const org = await sponsor("WALLET");
    mockPause.before = async () => {
      expect((await change(org, "PERSONAL")).status).toBe(200);
    };

    const res = await pay(org);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("NOT_ON_WALLET");
    expect(
      await prisma.walletTopUp.count({
        where: { billingAccountId: org.billingAccountId },
      }),
    ).toBe(0);
  });
});

describe("what is left after a change", () => {
  it("members the organisation owes stay listed, and nothing it paid itself is added", async () => {
    const org = await sponsor("PERSONAL");
    const learner = await addMember(org.orgId, "MEMBER");
    const own = await paidBooking(org, learner.userId, "CARD");
    await expectChanged(org, "PERSONAL", "WALLET");
    await paidBooking(org, learner.userId, "WALLET");

    const listed = await (
      await paidByMembers(jsonRequest("GET"), at(org))
    ).json();
    expect(listed.items.map((i: { id: string }) => i.id)).toEqual([own.id]);
    expect(listed.totalNetPaise).toBe(50_000);
  });

  it("money a late refund returned to an old wallet survives the next change", async () => {
    const org = await sponsor("PERSONAL", { walletBalancePaise: BigInt(700) });
    await expectChanged(org, "PERSONAL", "LICENSE");
    expect(Number((await account(org)).walletBalancePaise)).toBe(700);
  });
});

describe("closing the organisation", () => {
  it("counts each open thing by name, and a cancelled purchase order no longer keeps it open", async () => {
    const org = await sponsor("PERSONAL");
    const order = await prisma.purchaseOrder.create({
      data: {
        organizationId: org.orgId,
        poNumber: `PO-${randomUUID().slice(0, 8)}`,
        poDate: new Date(),
        totalAmountPaise: BigInt(10_000),
        remainingAmountPaise: BigInt(10_000),
      },
      select: { id: true },
    });
    const close = () => closeOrg(jsonRequest("DELETE"), at(org));
    const openContracts = await prisma.contract.count({
      where: {
        organizationId: org.orgId,
        status: { in: ["DRAFT", "ACTIVE"] },
      },
    });

    const refused = await close();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "ORG_WIND_DOWN_REQUIRED",
      counts: {
        purchaseOrders: 1,
        ...(openContracts > 0 && { contracts: openContracts }),
      },
    });

    await prisma.contract.updateMany({
      where: { organizationId: org.orgId },
      data: { status: "TERMINATED" },
    });
    await prisma.purchaseOrder.update({
      where: { id: order.id },
      data: { status: "CANCELLED" },
    });
    expect((await close()).status).toBe(200);
  });
});
