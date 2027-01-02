/**
 * Replacing or ending a licence contract partway through a period invoices the
 * days already used on the old terms: once, on the figure the person was shown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

import { runGenerateSubscriptionInvoices } from "../../../jobs/billing/generate-subscription-invoices";
import prisma from "../../../lib/prisma";
import { istDayStartOfKey } from "../../../lib/compliance/ist-period";
import { leavingBlockers } from "../../../lib/enterprise/funding-switch";
import { createOrgInvoice } from "../../../lib/payments/billing/create-org-invoice";
import {
  GET as readContract,
  PATCH as changeContract,
} from "../../../app/api/organizations/[orgId]/contracts/[contractId]/route";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { PATCH as platformAccount } from "../../../app/api/admin/organizations/[orgId]/billing-account/route";
import {
  runAsRegisteredPlatform,
  runAsUnregisteredPlatform,
} from "../../fixtures/gst-registered";
import {
  addMember,
  jsonRequest,
  seedSeat,
  seedSponsorOrg,
  type SponsorOrg,
} from "./harness-sponsor";
import { seedUser } from "../seed";

const access: { member: { id: string; role: "OWNER" }; org: object } =
  vi.hoisted(() => ({ member: { id: "", role: "OWNER" }, org: {} }));
const operator = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async () => ({
    error: null,
    session: { user: { id: "owner", timezone: "Asia/Kolkata" } },
    ...access,
  })),
  requireBackofficeSurface: vi.fn(async () => ({
    session: {
      user: { id: operator.id, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  })),
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/novu/stage-then-attempt")
  >("../../../lib/novu/stage-then-attempt")),
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

const day = (key: string) => istDayStartOfKey(key)!;
/** Ten in the morning in India on that day; only Date is faked. */
const at = (key: string) =>
  vi.setSystemTime(new Date(day(key).getTime() + 10 * 60 * 60 * 1000));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2027-01-13");
});
afterEach(() => vi.useRealTimers());

let org: SponsorOrg;
let contractId: string;

const FLAT = { model: "FLAT_FEE", flatFeePaise: 31_000_000 } as const;

/** A licence contract in force from 1 January, its period running from `from` to `to`. */
async function licence(
  terms: Partial<Prisma.BillingSubscriptionUncheckedCreateInput> = FLAT,
  { from = "2027-01-01", to = "2027-02-01", effectiveTo = "2027-12-31" } = {},
) {
  org = await seedSponsorOrg();
  operator.id = (await seedUser()).userId;
  await prisma.billingAccount.update({
    where: { id: org.billingAccountId },
    data: { fundingSource: "LICENSE" },
  });
  await prisma.organizationTaxInfo.create({
    data: {
      organizationId: org.orgId,
      gstStateCode: "27",
      registeredAddressLine1: "1 Test Road",
      registeredCity: "Mumbai",
      registeredPostalCode: "400001",
      registeredCountryCode: "IN",
    },
  });
  access.member = { id: org.owner.membershipId, role: "OWNER" };
  access.org = await prisma.organization.findUniqueOrThrow({
    where: { id: org.orgId },
  });
  const contract = await prisma.contract.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      status: "ACTIVE",
      effectiveFrom: day("2027-01-01"),
      effectiveTo: day(effectiveTo),
      paymentTermsDays: 30,
      subscription: {
        create: {
          billingAccountId: org.billingAccountId,
          model: "FLAT_FEE",
          cycle: "MONTHLY",
          currentCycleStart: day(from),
          currentCycleEnd: day(to),
          nextInvoiceAt: day(to),
          startsAt: day("2027-01-01"),
          endsAt: day(effectiveTo),
          ...terms,
        },
      },
    },
    select: { id: true },
  });
  contractId = contract.id;
}

const params = (id = contractId) => ({
  params: Promise.resolve({ orgId: org.orgId, contractId: id }),
});
const change = (body: object, id = contractId) =>
  supersede(jsonRequest("POST", { reason: "AMENDMENT", ...body }), params(id));
/** A new fee, which only the back office's door may set, answering like the other. */
async function reprice(body: {
  licenseModel?: string;
  licenseCycle?: string;
  licenseFeePaise?: number;
  licenseRatePerSeatPaise?: number;
  effectiveFrom?: string;
  licenceBillPaise?: number;
}) {
  const res = await platformAccount(
    jsonRequest("PATCH", {
      licence: {
        model: body.licenseModel,
        cycle: body.licenseCycle,
        feePaise: body.licenseFeePaise ?? body.licenseRatePerSeatPaise,
        effectiveFrom: body.effectiveFrom,
      },
      licenceBillPaise: body.licenceBillPaise,
      expectedContractId: (await clock()).contractId,
      reason: "Fee agreed with the organisation",
    }),
    { params: Promise.resolve({ orgId: org.orgId }) },
  );
  const answer = await res.json();
  return Response.json(
    res.ok ? { ...answer, contract: { id: answer.contractId } } : answer,
    { status: res.ok ? 201 : res.status },
  );
}
const end = (body: object = {}) =>
  changeContract(
    jsonRequest("PATCH", { status: "TERMINATED", ...body }),
    params(),
  );
const NEW_FEE = {
  licenseModel: "FLAT_FEE",
  licenseCycle: "MONTHLY",
  licenseFeePaise: 62_000_000,
};
const shown = async (id = contractId) =>
  (await (await readContract(jsonRequest("GET"), params(id))).json())
    .licenceBill;
const invoices = () =>
  prisma.organizationInvoice.findMany({
    where: { organizationId: org.orgId },
    orderBy: { createdAt: "asc" },
    include: { lineItems: true },
  });
const clock = () =>
  prisma.billingSubscription.findUniqueOrThrow({
    where: { billingAccountId: org.billingAccountId },
  });
const today = (key: string) => ({ effectiveFrom: day(key).toISOString() });
const billByHand = (from: string, to: string) =>
  prisma.$transaction((tx) =>
    createOrgInvoice(tx, {
      orgId: org.orgId,
      actorOrgMembershipId: org.owner.membershipId,
      input: {
        contractId,
        items: [{ description: "Licence", quantity: 1, unitPrice: 1 }],
        dueDate: day("2027-04-01"),
        billingCycleStart: day(from),
        billingCycleEnd: day(to),
        issueImmediately: false,
      },
    }),
  );

describe("changing the fee", () => {
  runAsRegisteredPlatform();

  it("invoices the days used on the old fee, once, and starts the new one today", async () => {
    await licence();
    const bill = await shown();
    // 12 of January's 31 days at ₹3,10,000, plus 18% GST.
    expect(bill).toEqual({
      from: day("2027-01-01").toISOString(),
      lastDay: day("2027-01-12").toISOString(),
      people: null,
      subtotalPaise: 12_000_000,
      taxPaise: 2_160_000,
      totalPaise: 14_160_000,
      currency: "INR",
    });

    const res = await reprice({
      ...NEW_FEE,
      ...today("2027-01-13"),
      licenceBillPaise: bill.totalPaise,
    });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    const successor = (await res.json()).contract.id;

    const [used, ...others] = await invoices();
    expect(others).toEqual([]);
    expect(used).toMatchObject({
      contractId,
      status: "ISSUED",
      autoGenerated: true,
      subtotalPaise: 12_000_000,
      igstPaise: 2_160_000,
      cgstPaise: 0,
      sgstPaise: 0,
      totalPaise: 14_160_000,
      billingCycleStart: day("2027-01-01"),
      billingCycleEnd: day("2027-01-13"),
    });
    expect(used.lineItems).toMatchObject([
      { quantity: 1, unitPricePaise: 12_000_000 },
    ]);
    expect(used.lineItems[0].description).toContain("12 of 31 days");
    expect(await clock()).toMatchObject({
      contractId: successor,
      flatFeePaise: 62_000_000,
      currentCycleStart: day("2027-01-13"),
      currentCycleEnd: day("2027-02-13"),
    });
    expect(
      await prisma.ledgerTransaction.count({
        where: { idempotencyKey: `invoice-issued:${used.id}` },
      }),
    ).toBe(1);
    expect(
      await prisma.orgAuditLog.findMany({
        where: { organizationId: org.orgId, category: "INVOICE" },
        select: { action: true, actorOrgMembershipId: true },
      }),
    ).toEqual([
      {
        action: "INVOICE_GENERATED",
        actorOrgMembershipId: `__admin_stub_${operator.id}`,
      },
    ]);

    // The job then bills the new terms from today, not the days already billed.
    at("2027-02-14");
    await runGenerateSubscriptionInvoices({});
    expect((await invoices()).slice(1)).toMatchObject([
      {
        contractId: successor,
        subtotalPaise: 62_000_000,
        billingCycleStart: day("2027-01-13"),
      },
    ]);
  });

  it("keeps the days before a later invoice raised by hand billable", async () => {
    await licence();
    await billByHand("2027-01-20", "2027-02-01");
    const { totalPaise } = await shown();
    const res = await reprice({
      ...NEW_FEE,
      ...today("2027-01-13"),
      licenceBillPaise: totalPaise,
    });
    expect(res.status).toBe(201);
    expect((await clock()).currentCycleStart).toEqual(day("2027-01-13"));

    at("2027-02-14");
    await runGenerateSubscriptionInvoices({});
    // 13 to 19 January and 1 to 12 February: 19 of the 31 days at the new fee.
    expect((await invoices()).at(-1)).toMatchObject({
      subtotalPaise: 38_000_000,
    });
  });

  it("adds a fee for each person at the count the normal invoice uses, tax split by head", async () => {
    await licence({
      model: "PER_SEAT",
      ratePerSeatPaise: 33_333,
      activeSeatCount: 7,
    });
    const program = await prisma.program.create({
      data: {
        contractId,
        type: "LICENSED_SEAT",
        name: "Places",
        licensedSeatConfig: {
          create: { cycle: "MONTHLY", ratePerSeatPaise: 33_333 },
        },
      },
    });
    for (let n = 0; n < 7; n += 1) {
      const learner = await addMember(org.orgId, "MEMBER");
      await seedSeat(program.id, learner.membershipId, {
        periodStart: day("2027-01-01"),
        periodEnd: day("2027-02-01"),
        createdAt: day("2027-01-01"),
      });
    }
    await prisma.organizationTaxInfo.update({
      where: { organizationId: org.orgId },
      data: { gstStateCode: "06" },
    });
    // 7 × ₹333.33 × 12 / 31 = 90,321.68 paise, rounded once.
    const bill = await shown();
    expect(bill).toMatchObject({ people: 7, subtotalPaise: 90_322 });

    const res = await reprice({
      ...today("2027-01-13"),
      licenseModel: "PER_SEAT",
      licenseCycle: "MONTHLY",
      licenseRatePerSeatPaise: 50_000,
      licenceBillPaise: bill.totalPaise,
    });
    expect(res.status).toBe(201);
    const [used] = await invoices();
    expect(used.subtotalPaise).toBe(90_322);
    expect(used.igstPaise).toBe(0);
    expect(used.cgstPaise + used.sgstPaise).toBe(16_258);
    expect(used.subtotalPaise + used.cgstPaise + used.sgstPaise).toBe(
      used.totalPaise,
    );
    expect(
      used.lineItems.reduce((s, l) => s + l.quantity * l.unitPricePaise, 0),
    ).toBe(used.subtotalPaise);
  });

  it.each([
    ["2027-01-01", 0, "2027-01-01"],
    ["2027-01-31", 30, "2027-01-31"],
    // The renewal job has not reached the period that ended today.
    ["2027-02-01", 31, "2027-02-01"],
    ["2027-02-03", 31 + (2 * 31) / 28, "2027-02-03"],
  ])("changed on %s bills %s of 31 days", async (on, days, next) => {
    await licence();
    at(on);
    const bill = await shown();
    const res = await reprice({
      ...NEW_FEE,
      ...today(on),
      ...(bill && { licenceBillPaise: bill.totalPaise }),
    });
    expect(res.status).toBe(201);
    const billed = await invoices();
    expect(billed.reduce((sum, i) => sum + i.subtotalPaise, 0)).toBe(
      Math.round(1_000_000 * days),
    );
    expect(billed).toHaveLength(days === 0 ? 0 : 1);
    expect((await clock()).currentCycleStart).toEqual(day(next));
  });

  it("refuses an amount that is no longer right, with the right one, and changes nothing", async () => {
    await licence();
    const { totalPaise } = await shown();
    at("2027-01-14");

    for (const licenceBillPaise of [totalPaise, undefined]) {
      const res = await reprice({
        ...NEW_FEE,
        ...today("2027-01-14"),
        licenceBillPaise,
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "LICENCE_BILL_CHANGED",
        licenceBill: { subtotalPaise: 13_000_000, totalPaise: 15_340_000 },
      });
    }
    expect(await invoices()).toEqual([]);
    expect(await clock()).toMatchObject({
      contractId,
      currentCycleStart: day("2027-01-01"),
    });
    expect(
      await prisma.contract.findMany({
        where: { organizationId: org.orgId },
        select: { id: true, status: true },
      }),
    ).toEqual([{ id: contractId, status: "ACTIVE" }]);
  });

  it("bills once when the change is sent twice, at once or again later", async () => {
    await licence();
    const { totalPaise } = await shown();
    const body = {
      ...NEW_FEE,
      ...today("2027-01-13"),
      licenceBillPaise: totalPaise,
    };
    const both = await Promise.all([reprice(body), reprice(body)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await reprice(body)).status).toBe(409);
    expect(await invoices()).toMatchObject([{ subtotalPaise: 12_000_000 }]);
  });

  it("bills each day once when the renewal job runs at the same moment", async () => {
    await licence();
    at("2027-02-03");
    const send = async () =>
      reprice({
        ...NEW_FEE,
        ...today("2027-02-03"),
        licenceBillPaise: (await shown()).totalPaise,
      });
    const { totalPaise } = await shown();
    const [first] = await Promise.all([
      reprice({
        ...NEW_FEE,
        ...today("2027-02-03"),
        licenceBillPaise: totalPaise,
      }),
      runGenerateSubscriptionInvoices({}),
    ]);
    // When the job won, what is left to bill has changed, so the person is asked again.
    if (first.status !== 201) {
      expect(await first.json()).toMatchObject({
        code: "LICENCE_BILL_CHANGED",
      });
      expect((await send()).status).toBe(201);
    }
    await runGenerateSubscriptionInvoices({});
    const billed = await invoices();
    expect(billed.reduce((sum, i) => sum + i.subtotalPaise, 0)).toBe(
      31_000_000 + Math.round((31_000_000 * 2) / 28),
    );
    expect((await clock()).currentCycleStart).toEqual(day("2027-02-03"));
  });

  it("bills nothing when the period is claimed between its read and its own claim", async () => {
    await licence();
    at("2027-02-03");
    const { totalPaise } = await shown();
    let sent: ReturnType<typeof reprice> | undefined;
    // The job's claim, held open while the change reads the old clock and waits for the row.
    await prisma.$transaction(async (tx) => {
      await tx.billingSubscription.update({
        where: { contractId },
        data: {
          currentCycleStart: day("2027-02-01"),
          currentCycleEnd: day("2027-03-01"),
          nextInvoiceAt: day("2027-03-01"),
        },
      });
      sent = reprice({
        ...NEW_FEE,
        ...today("2027-02-03"),
        licenceBillPaise: totalPaise,
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    const res = await sent!;
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "LICENCE_BILL_CHANGED" });
    expect(await invoices()).toEqual([]);
    expect(await shown()).toMatchObject({
      from: day("2027-02-01").toISOString(),
      subtotalPaise: Math.round((31_000_000 * 2) / 28),
    });
  });

  it("does not bill a period invoiced in advance, and starts the new fee after it", async () => {
    await licence();
    await prisma.organizationInvoice.create({
      data: {
        organizationId: org.orgId,
        billingAccountId: org.billingAccountId,
        contractId,
        invoiceNumber: "HAND-1",
        status: "PAID",
        subtotalPaise: 31_000_000,
        totalPaise: 31_000_000,
        dueDate: day("2027-02-01"),
        billingCycleStart: day("2027-01-01"),
        billingCycleEnd: day("2027-02-01"),
      },
    });
    expect(await shown()).toBeNull();

    const res = await reprice({ ...NEW_FEE, ...today("2027-01-13") });
    expect(res.status).toBe(201);
    expect(await invoices()).toHaveLength(1);
    expect((await clock()).currentCycleStart).toEqual(day("2027-02-01"));
  });

  it("starts backdated terms after the days already invoiced", async () => {
    await licence(FLAT, { from: "2027-02-01", to: "2027-03-01" });
    at("2027-02-10");
    await prisma.organizationInvoice.create({
      data: {
        organizationId: org.orgId,
        billingAccountId: org.billingAccountId,
        contractId,
        invoiceNumber: "JAN-1",
        status: "PAID",
        subtotalPaise: 31_000_000,
        totalPaise: 31_000_000,
        dueDate: day("2027-03-01"),
        billingCycleStart: day("2027-01-01"),
        billingCycleEnd: day("2027-02-01"),
      },
    });
    const res = await reprice({ ...NEW_FEE, ...today("2027-01-20") });
    expect(res.status).toBe(201);
    expect(await invoices()).toHaveLength(1);
    expect((await clock()).currentCycleStart).toEqual(day("2027-02-01"));
  });

  it("makes no invoice while the fee stays the same: the period is billed once, at its end", async () => {
    await licence();
    const res = await change({
      ...today("2027-01-13"),
      paymentTermsDays: 45,
      licenseModel: "FLAT_FEE",
      licenseCycle: "MONTHLY",
      licenseFeePaise: 31_000_000,
    });
    expect(res.status).toBe(201);
    expect(await invoices()).toEqual([]);

    at("2027-02-02");
    await runGenerateSubscriptionInvoices({});
    expect(await invoices()).toMatchObject([
      {
        contractId: (await res.json()).contract.id,
        subtotalPaise: 31_000_000,
        billingCycleStart: day("2027-01-01"),
        billingCycleEnd: day("2027-02-01"),
      },
    ]);
  });

  it("leaves an early renewal as it is, with nothing to invoice today", async () => {
    await licence();
    const res = await change({ ...today("2027-01-13"), reason: "RENEWAL" });
    expect(res.status).toBe(201);
    expect(await invoices()).toEqual([]);
    expect(await clock()).toMatchObject({
      flatFeePaise: 31_000_000,
      currentCycleStart: day("2027-01-01"),
      currentCycleEnd: day("2027-02-01"),
    });
  });

  it("invoices the last days of a term that ran out before it is renewed", async () => {
    await licence(FLAT, { effectiveTo: "2027-01-11" });
    const bill = await shown();
    expect(bill).toMatchObject({
      lastDay: day("2027-01-10").toISOString(),
      subtotalPaise: 10_000_000,
    });
    const res = await change({
      reason: "RENEWAL",
      ...today("2027-01-11"),
      licenceBillPaise: bill.totalPaise,
    });
    expect(res.status).toBe(201);
    expect(await invoices()).toMatchObject([{ subtotalPaise: 10_000_000 }]);
    expect((await clock()).currentCycleStart).toEqual(day("2027-01-11"));
  });

  it("draws the purchase order the organisation needs, or holds the invoice as a draft", async () => {
    await licence();
    await prisma.organization.update({
      where: { id: org.orgId },
      data: { requiresPO: true },
    });
    const order = await prisma.purchaseOrder.create({
      data: {
        organizationId: org.orgId,
        poNumber: "PO-1",
        poDate: day("2027-01-01"),
        totalAmountPaise: 15_000_000,
        remainingAmountPaise: 15_000_000,
      },
    });
    // A signed contract of such an organisation carries its order.
    await prisma.contract.update({
      where: { id: contractId },
      data: { purchaseOrderId: order.id },
    });
    const { totalPaise } = await shown();
    const first = await reprice({
      ...NEW_FEE,
      ...today("2027-01-13"),
      licenceBillPaise: totalPaise,
    });
    expect(first.status).toBe(201);
    const left = await prisma.purchaseOrder.findUniqueOrThrow({
      where: { id: order.id },
    });
    expect(left.remainingAmountPaise).toBe(15_000_000 - totalPaise);

    const second = (await first.json()).contract.id;
    at("2027-01-20");
    const again = await shown(second);
    const res = await reprice({
      ...NEW_FEE,
      licenseFeePaise: 1_000_000,
      ...today("2027-01-20"),
      licenceBillPaise: again.totalPaise,
    });
    expect(res.status).toBe(201);
    expect(await invoices()).toMatchObject([
      { status: "ISSUED", purchaseOrderId: order.id },
      { status: "DRAFT", purchaseOrderId: null, contractId: second },
    ]);
  });
});

describe("ending the contract", () => {
  runAsRegisteredPlatform();

  const blockers = async () =>
    (
      await leavingBlockers(prisma, {
        id: org.billingAccountId,
        ownerOrgId: org.orgId,
        fundingSource: "LICENSE",
        walletBalancePaise: null,
      })
    ).map((b) => b.code);

  it("invoices the days used before today, once, and leaves nothing uninvoiced", async () => {
    await licence();
    const { totalPaise } = await shown();
    expect((await end()).status).toBe(409);

    const both = await Promise.all([
      end({ licenceBillPaise: totalPaise }),
      end({ licenceBillPaise: totalPaise }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await invoices()).toMatchObject([
      { contractId, status: "ISSUED", subtotalPaise: 12_000_000 },
    ]);
    expect(await blockers()).toEqual(["INVOICE_UNPAID"]);
  });

  it("lets an invoice be raised by hand from the day the licence closed", async () => {
    await licence();
    const { totalPaise } = await shown();
    expect((await end({ licenceBillPaise: totalPaise })).status).toBe(200);

    // The closing invoice stops partway through the 13th, which it doesn't bill.
    await expect(billByHand("2027-01-12", "2027-02-01")).rejects.toMatchObject({
      code: "LICENCE_DAYS_ALREADY_INVOICED",
    });
    await expect(billByHand("2027-01-13", "2027-02-01")).resolves.toBeDefined();
  });

  it("invoices nothing on the first day of a period", async () => {
    await licence();
    at("2027-01-01");
    expect(await shown()).toBeNull();
    expect((await end()).status).toBe(200);
    expect(await invoices()).toEqual([]);
    expect(await blockers()).toEqual([]);
  });

  it("lets a per-person period nobody held a place in pass, with nothing open", async () => {
    await licence({ model: "PER_SEAT", ratePerSeatPaise: 50_000 });
    expect(await shown()).toMatchObject({ people: 0, totalPaise: 0 });
    expect((await end({ licenceBillPaise: 0 })).status).toBe(200);
    expect(await invoices()).toEqual([]);
    expect(await blockers()).toEqual([]);
  });
});

describe("while no GST invoice can be issued", () => {
  runAsUnregisteredPlatform();

  it("refuses a new fee, which would drop the used days, and lets the contract end with them open", async () => {
    await licence();
    expect(await shown()).toBeNull();
    const res = await reprice({ ...NEW_FEE, ...today("2027-01-13") });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "GST_REGISTRATION_REQUIRED",
    });

    expect((await end()).status).toBe(200);
    expect(await clock()).toMatchObject({
      currentCycleStart: day("2027-01-01"),
    });
  });
});
