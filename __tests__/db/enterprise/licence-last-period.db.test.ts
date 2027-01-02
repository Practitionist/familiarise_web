/**
 * The last period of a licence ends when its term does. It is invoiced once, by
 * whichever of the licence, renewal or expiry jobs reaches it first, whatever
 * was changed or raised by hand before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureMessage } from "@sentry/nextjs";
import type { BillingCycle, Prisma } from "@prisma/client";

import { runGenerateSubscriptionInvoices } from "../../../jobs/billing/generate-subscription-invoices";
import { runAutoRenewContracts } from "../../../jobs/contracts/auto-renew-contracts";
import { runExpireContracts } from "../../../jobs/contracts/expire-contracts";
import {
  istDayOfMonth,
  istDayStartOfKey,
} from "../../../lib/compliance/ist-period";
import { nextPeriodEnd } from "../../../lib/enterprise/cycle-engine";
import { leavingBlockers } from "../../../lib/enterprise/funding-switch";
import { dispatchInvoiceIssued } from "../../../lib/payments/billing/invoice-issued-event";
import { createOrgInvoice } from "../../../lib/payments/billing/create-org-invoice";
import prisma from "../../../lib/prisma";
import {
  GET as readContract,
  PATCH as changeContract,
} from "../../../app/api/organizations/[orgId]/contracts/[contractId]/route";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { PATCH as platformAccount } from "../../../app/api/admin/organizations/[orgId]/billing-account/route";
import { PATCH as cancelInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import {
  REGISTERED_TEST_GSTIN,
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
vi.mock("@sentry/nextjs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@sentry/nextjs")>()),
  captureMessage: vi.fn(),
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/novu/stage-then-attempt")
  >("../../../lib/novu/stage-then-attempt")),
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
vi.mock(
  "../../../lib/payments/billing/invoice-issued-event",
  async (importOriginal) => {
    const real =
      await importOriginal<
        typeof import("../../../lib/payments/billing/invoice-issued-event")
      >();
    return { dispatchInvoiceIssued: vi.fn(real.dispatchInvoiceIssued) };
  },
);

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

const YEAR_FEE = 120_000_000;
const MONTH_FEE = 31_000_000;
const MONTHLY = {
  cycle: "MONTHLY",
  flatFeePaise: MONTH_FEE,
} as const;

/** A licence on a term from 1 January 2027; a yearly flat fee on one year by default. */
async function licence(
  terms: Partial<Prisma.BillingSubscriptionUncheckedCreateInput> = {},
  { effectiveTo = "2028-01-01", autoRenew = false } = {},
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
  const end = terms.cycle === "MONTHLY" ? "2027-02-01" : "2028-01-01";
  const contract = await prisma.contract.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      status: "ACTIVE",
      autoRenew,
      effectiveFrom: day("2027-01-01"),
      effectiveTo: day(effectiveTo),
      paymentTermsDays: 30,
      subscription: {
        create: {
          billingAccountId: org.billingAccountId,
          model: "FLAT_FEE",
          cycle: "ANNUAL",
          flatFeePaise: YEAR_FEE,
          currentCycleStart: day("2027-01-01"),
          currentCycleEnd: day(end),
          nextInvoiceAt: day(end),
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

const invoices = () =>
  prisma.organizationInvoice.findMany({
    where: { organizationId: org.orgId },
    orderBy: [{ createdAt: "asc" }, { billingCycleStart: "asc" }],
    include: { lineItems: { orderBy: { position: "asc" } } },
  });
const subtotals = async () => (await invoices()).map((i) => i.subtotalPaise);
const clock = () =>
  prisma.billingSubscription.findUniqueOrThrow({
    where: { billingAccountId: org.billingAccountId },
  });
const blockers = async () =>
  (
    await leavingBlockers(prisma, {
      id: org.billingAccountId,
      ownerOrgId: org.orgId,
      fundingSource: "LICENSE",
      walletBalancePaise: null,
    })
  ).map((b) => b.code);
const params = () => ({
  params: Promise.resolve({ orgId: org.orgId, contractId }),
});
const billByHand = (
  from: string,
  to: string,
  unitPrice: number,
  { draft = false } = {},
) =>
  prisma.$transaction((tx) =>
    createOrgInvoice(tx, {
      orgId: org.orgId,
      actorOrgMembershipId: org.owner.membershipId,
      input: {
        contractId,
        items: [{ description: "Licence", quantity: 1, unitPrice }],
        dueDate: day("2028-02-01"),
        billingCycleStart: day(from),
        billingCycleEnd: day(to),
        issueImmediately: !draft,
      },
    }),
  );
/** The organisation cancelling its own draft. */
const cancel = (invoiceId: string) =>
  cancelInvoice(jsonRequest("PATCH", { status: "CANCELLED" }), {
    params: Promise.resolve({ orgId: org.orgId, invoiceId }),
  });
/** Every job that can reach an ended term, at once and then again. */
const everyJob = async () => {
  await Promise.all([
    runGenerateSubscriptionInvoices({}),
    runAutoRenewContracts({}),
    runExpireContracts({}),
  ]);
  await runGenerateSubscriptionInvoices({});
  await runAutoRenewContracts({});
  await runExpireContracts({});
};

describe("a term that runs out", () => {
  runAsRegisteredPlatform();

  it("invoices the year's fee once when the one-year term runs out", async () => {
    await licence();
    at("2028-01-02");
    expect(await blockers()).toEqual(["LICENCE_IN_FORCE"]);
    await runGenerateSubscriptionInvoices({});
    await runGenerateSubscriptionInvoices({});
    expect(await invoices()).toMatchObject([
      {
        contractId,
        status: "ISSUED",
        subtotalPaise: YEAR_FEE,
        billingCycleStart: day("2027-01-01"),
        billingCycleEnd: day("2028-01-01"),
      },
    ]);
    await runExpireContracts({});
    expect(await blockers()).toEqual(["INVOICE_UNPAID"]);
    expect(
      await prisma.ledgerTransaction.count({
        where: {
          idempotencyKey: `invoice-issued:${(await invoices())[0].id}`,
        },
      }),
    ).toBe(1);
  });

  it("counts the people on the licence before the expiry job closes their places", async () => {
    await licence({
      model: "PER_SEAT",
      flatFeePaise: null,
      ratePerSeatPaise: 100_000,
      activeSeatCount: 1,
    });
    const program = await prisma.program.create({
      data: {
        contractId,
        type: "LICENSED_SEAT",
        name: "Places",
        coveredPlanTypes: ["CONSULTATION"],
        licensedSeatConfig: {
          create: {
            cycle: "ANNUAL",
            ratePerSeatPaise: 100_000,
            coveredEngagementsPerCycle: 4,
          },
        },
      },
    });
    const learner = await addMember(org.orgId, "MEMBER");
    await seedSeat(program.id, learner.membershipId, {
      periodStart: day("2027-01-01"),
      periodEnd: day("2028-01-01"),
      createdAt: day("2027-01-01"),
    });
    at("2028-01-02");

    await runExpireContracts({});
    await runGenerateSubscriptionInvoices({});

    expect(await subtotals()).toEqual([100_000]);
    expect((await clock()).activeSeatCount).toBe(0);
    expect(await blockers()).toEqual(["INVOICE_UNPAID"]);
  });

  it("bills every period a job was late for, the last one by its days, once", async () => {
    await licence(MONTHLY, { effectiveTo: "2027-03-15" });
    at("2027-05-02");
    await everyJob();
    // January and February whole, then 14 of March's 31 days.
    const [bill, ...others] = await invoices();
    expect(others).toEqual([]);
    expect(bill.lineItems.map((l) => l.unitPricePaise)).toEqual([
      MONTH_FEE,
      MONTH_FEE,
      14_000_000,
    ]);
    expect(bill).toMatchObject({
      billingCycleStart: day("2027-01-01"),
      billingCycleEnd: day("2027-03-15"),
    });
    expect(bill.lineItems[2].description).toContain("14 of 31 days");
    expect((await clock()).currentCycleStart).toEqual(day("2027-03-15"));
  });

  it("bills once after a run that failed partway", async () => {
    await licence();
    at("2028-01-02");
    const writes = vi.mocked(dispatchInvoiceIssued);
    const real = writes.getMockImplementation()!;
    let crash = true;
    // The job reads every suite's subscriptions, so only this one's write fails.
    writes.mockImplementation(async (tx, orgId, facts) => {
      if (crash && orgId === org.orgId) {
        crash = false;
        throw new Error("crash");
      }
      return real(tx, orgId, facts);
    });
    await runGenerateSubscriptionInvoices({});
    expect(await invoices()).toEqual([]);
    expect((await clock()).currentCycleStart).toEqual(day("2027-01-01"));

    await runGenerateSubscriptionInvoices({});
    await runGenerateSubscriptionInvoices({});
    expect(await subtotals()).toEqual([YEAR_FEE]);
  });

  it("does not bill the days an invoice raised by hand covers", async () => {
    await licence();
    await billByHand("2027-01-01", "2028-01-01", YEAR_FEE);
    at("2028-01-02");
    await everyJob();
    expect(await subtotals()).toEqual([YEAR_FEE]);
    expect(await blockers()).toEqual(["INVOICE_UNPAID"]);
  });

  it("bills only what an invoice raised by hand leaves over", async () => {
    await licence(MONTHLY, { effectiveTo: "2027-02-01" });
    await billByHand("2027-01-11", "2027-01-21", 10_000_000);
    at("2027-02-02");
    await everyJob();
    // 21 of 31 days: 1 to 10 and 21 to 31 January.
    expect(await subtotals()).toEqual([10_000_000, 21_000_000]);
  });

  it("refuses an invoice by hand for days already invoiced", async () => {
    await licence();
    at("2028-01-02");
    await runGenerateSubscriptionInvoices({});
    await expect(
      billByHand("2027-12-01", "2028-01-01", 1),
    ).rejects.toMatchObject({ code: "LICENCE_DAYS_ALREADY_INVOICED" });
  });

  it("bills nothing more after the contract is ended by hand", async () => {
    await licence();
    at("2028-01-02");
    const bill = (
      await (await readContract(jsonRequest("GET"), params())).json()
    ).licenceBill;
    const res = await changeContract(
      jsonRequest("PATCH", {
        status: "TERMINATED",
        licenceBillPaise: bill.totalPaise,
      }),
      params(),
    );
    expect(res.status).toBe(200);
    await everyJob();
    expect(await subtotals()).toEqual([YEAR_FEE]);
  });

  it("bills nothing more when it is renewed by hand after the job billed it", async () => {
    await licence();
    at("2028-01-02");
    await runGenerateSubscriptionInvoices({});
    const res = await supersede(
      jsonRequest("POST", { reason: "RENEWAL" }),
      params(),
    );
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    await everyJob();
    expect(await subtotals()).toEqual([YEAR_FEE]);
    expect((await clock()).currentCycleStart).toEqual(day("2028-01-01"));
  });

  it("bills a term renewed early once, under the successor", async () => {
    await licence();
    at("2027-12-01");
    const res = await supersede(
      jsonRequest("POST", { reason: "RENEWAL" }),
      params(),
    );
    expect(res.status).toBe(201);
    at("2028-01-02");
    await everyJob();
    expect(await invoices()).toMatchObject([
      {
        contractId: (await res.json()).contract.id,
        subtotalPaise: YEAR_FEE,
        billingCycleStart: day("2027-01-01"),
      },
    ]);
  });

  it("bills the old fee to the change and the new fee to the end, once each", async () => {
    await licence(MONTHLY, { effectiveTo: "2027-02-01" });
    at("2027-01-21");
    const res = await platformAccount(
      jsonRequest("PATCH", {
        licence: {
          model: "FLAT_FEE",
          cycle: "MONTHLY",
          feePaise: 2 * MONTH_FEE,
        },
        licenceBillPaise: 23_600_000,
        expectedContractId: contractId,
        reason: "New fee agreed",
      }),
      { params: Promise.resolve({ orgId: org.orgId }) },
    );
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    at("2027-02-02");
    await everyJob();
    // 20 days at the old fee, then 11 of the 31 days from 21 January at the new.
    expect(await subtotals()).toEqual([20_000_000, 22_000_000]);
  });
});

describe("a draft raised by hand", () => {
  runAsRegisteredPlatform();

  it("gives its days back while billing has not passed them", async () => {
    await licence(MONTHLY);
    const { invoice } = await billByHand("2027-01-11", "2027-01-21", 1, {
      draft: true,
    });
    expect((await cancel(invoice.id)).status).toBe(200);
    at("2027-02-02");
    await runGenerateSubscriptionInvoices({});
    expect((await subtotals()).slice(1)).toEqual([MONTH_FEE]);
  });

  it("is kept once billing has moved past its days", async () => {
    await licence(MONTHLY);
    const { invoice } = await billByHand("2027-01-01", "2027-02-01", 1, {
      draft: true,
    });
    at("2027-02-02");
    await runGenerateSubscriptionInvoices({});
    expect((await clock()).currentCycleStart).toEqual(day("2027-02-01"));

    const res = await cancel(invoice.id);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("can't be cancelled");
    expect(await invoices()).toMatchObject([{ status: "DRAFT" }]);
  });

  it("gives its days back once its contract has ended, and the job bills them", async () => {
    await licence(MONTHLY);
    const { invoice } = await billByHand("2027-01-01", "2027-01-11", 1, {
      draft: true,
    });
    // Ended by hand while no GST invoice could be issued, so its days stayed open.
    await prisma.contract.update({
      where: { id: contractId },
      data: { status: "TERMINATED" },
    });
    await prisma.billingSubscription.update({
      where: { billingAccountId: org.billingAccountId },
      data: { endsAt: day("2027-01-13") },
    });
    at("2027-01-14");
    expect((await cancel(invoice.id)).status).toBe(200);
    await everyJob();
    // 1 to 12 January, of 31 days.
    expect((await subtotals()).slice(1)).toEqual([(12 * MONTH_FEE) / 31]);
  });
});

describe("the draft of a licence's last days", () => {
  runAsRegisteredPlatform();

  it.each([
    ["from the period's first day", null],
    ["after days invoiced by hand", "2027-01-06"],
  ])(
    "can be cancelled after the contract ended partway, and its days %s are billed once more at the same price",
    async (_, handUntil) => {
      await licence(MONTHLY);
      const needsOrder = (requiresPO: boolean) =>
        prisma.organization.update({
          where: { id: org.orgId },
          data: { requiresPO },
        });
      if (handUntil) {
        const { invoice } = await billByHand("2027-01-01", handUntil, 1);
        await prisma.organizationInvoice.update({
          where: { id: invoice.id },
          data: { status: "PAID", paidAt: new Date() },
        });
      }
      // No order covers it, so the last invoice waits as a draft.
      await needsOrder(true);
      at("2027-01-13");
      const shown = (
        await (await readContract(jsonRequest("GET"), params())).json()
      ).licenceBill;
      const ended = await changeContract(
        jsonRequest("PATCH", {
          status: "TERMINATED",
          licenceBillPaise: shown.totalPaise,
        }),
        params(),
      );
      expect(ended.status).toBe(200);
      const draft = (await invoices()).at(-1)!;
      expect(draft).toMatchObject({
        status: "DRAFT",
        subtotalPaise: shown.subtotalPaise,
      });

      expect((await cancel(draft.id)).status).toBe(200);
      await needsOrder(false);
      at("2027-01-14");
      await everyJob();
      const again = (await invoices()).slice(handUntil ? 2 : 1);
      expect(again).toMatchObject([
        { status: "ISSUED", subtotalPaise: shown.subtotalPaise },
      ]);
    },
  );
});

describe("what a job passes over", () => {
  runAsRegisteredPlatform();

  /** A monthly licence whose one-month term is over, first in the job's queue. */
  async function ended(
    queuedAt: string,
    terms: Parameters<typeof licence>[0] = {},
    autoRenew = false,
  ) {
    await licence(
      { ...MONTHLY, nextInvoiceAt: day(queuedAt), ...terms },
      { effectiveTo: "2027-02-01", autoRenew },
    );
    return org.orgId;
  }
  const invoicesOf = (organizationId: string) =>
    prisma.organizationInvoice.count({ where: { organizationId } });

  it("gives the claim to a licence with something to bill, past ended ones with nobody on them", async () => {
    const nobody = {
      model: "PER_SEAT",
      flatFeePaise: null,
      ratePerSeatPaise: 100_000,
      activeSeatCount: 0,
    } as const;
    await ended("2001-01-01", nobody);
    await ended("2001-01-02", nobody);
    const payable = await ended("2001-01-03");
    at("2027-02-02");

    await runGenerateSubscriptionInvoices({ limit: 1 });

    expect(await invoicesOf(payable)).toBe(1);
  });

  it.each([
    ["licence", runGenerateSubscriptionInvoices, false],
    ["expiry", runExpireContracts, false],
    ["renewal", runAutoRenewContracts, true],
  ] as const)(
    "%s job: bills nobody suspended after it chose its work",
    async (_job, run, autoRenew) => {
      const organizationId = await ended("2001-01-01", {}, autoRenew);
      at("2027-02-02");
      const transaction = prisma.$transaction.bind(prisma);
      const spy = vi.spyOn(prisma, "$transaction").mockImplementation((async (
        ...args: Parameters<typeof transaction>
      ) => {
        await prisma.organization.update({
          where: { id: organizationId },
          data: { status: "SUSPENDED" },
        });
        return transaction(...args);
      }) as typeof prisma.$transaction);
      try {
        await run({});
      } finally {
        spy.mockRestore();
      }
      expect(await invoicesOf(organizationId)).toBe(0);
      expect((await clock()).currentCycleStart).toEqual(day("2027-01-01"));
    },
  );

  it("reports the notices that failed once for the whole run", async () => {
    await ended("2001-01-01");
    await ended("2001-01-02");
    at("2027-02-02");
    vi.mocked(captureMessage).mockClear();

    await runGenerateSubscriptionInvoices({});

    // No mail provider here, so both organisations' receipts fail.
    expect(
      vi
        .mocked(captureMessage)
        .mock.calls.filter(([message]) => message.includes("BILLING")),
    ).toHaveLength(1);
  });
});

describe("a term the renewal job carries on", () => {
  runAsRegisteredPlatform();

  it("invoices the old term's last period on the old contract, once", async () => {
    await licence({}, { autoRenew: true });
    at("2028-01-02");
    // The second of two runs is refused by the job's lease.
    await Promise.allSettled([
      runAutoRenewContracts({}),
      runAutoRenewContracts({}),
      runGenerateSubscriptionInvoices({}),
    ]);
    await everyJob();

    expect(await invoices()).toMatchObject([
      {
        contractId,
        status: "ISSUED",
        subtotalPaise: YEAR_FEE,
        billingCycleStart: day("2027-01-01"),
        billingCycleEnd: day("2028-01-01"),
      },
    ]);
    const after = await clock();
    expect(after.contractId).not.toBe(contractId);
    expect(after).toMatchObject({
      currentCycleStart: day("2028-01-01"),
      startsAt: day("2028-01-01"),
    });
    expect(await blockers()).toEqual(["LICENCE_IN_FORCE", "INVOICE_UNPAID"]);
  });
});

/** The dates of a licence that bills on from days invoiced ahead, and of its end. */
interface ResumedLicence {
  cycle: BillingCycle;
  startsAt: string;
  /** Invoiced ahead by hand, from the start up to here. */
  paidUntil: string;
  /** The running period, when earlier ones have been billed since. */
  runsFrom?: string;
  ends: string;
  perPerson?: true;
}

describe("the draft of a licence that had been paid ahead", () => {
  runAsRegisteredPlatform();

  const needsOrder = (requiresPO: boolean) =>
    prisma.organization.update({
      where: { id: org.orgId },
      data: { requiresPO },
    });
  const lastLines = async () =>
    (await invoices())
      .at(-1)!
      .lineItems.map(({ description, quantity, unitPricePaise }) => ({
        description,
        quantity,
        unitPricePaise,
      }));
  /** Cancels the draft the jobs leave at the end, and returns what it asked and what is asked after. */
  async function cancelledAndBilledAgain() {
    await needsOrder(true);
    await everyJob();
    const draft = (await invoices()).at(-1)!;
    expect(draft.status).toBe("DRAFT");
    const asked = await lastLines();
    expect((await cancel(draft.id)).status).toBe(200);
    await needsOrder(false);
    await everyJob();
    const again = (await invoices()).at(-1)!;
    expect(again.status).toBe("ISSUED");
    expect(again.id).not.toBe(draft.id);
    return { draft, asked, again };
  }

  it("asks the same once more when a renewal went on from the days paid ahead", async () => {
    await licence(
      {
        ...MONTHLY,
        startsAt: day("2027-01-15"),
        currentCycleStart: day("2027-01-15"),
        currentCycleEnd: day("2027-02-15"),
        nextInvoiceAt: day("2027-02-15"),
      },
      { effectiveTo: "2027-02-15" },
    );
    await billByHand("2027-02-15", "2027-03-10", 1);
    at("2027-02-15");
    const renewed = await supersede(
      jsonRequest("POST", { reason: "RENEWAL", licenceBillPaise: 36_580_000 }),
      params(),
    );
    expect(renewed.status).toBe(201);
    expect(await clock()).toMatchObject({
      startsAt: day("2027-02-15"),
      currentCycleStart: day("2027-03-10"),
      currentCycleEnd: day("2027-04-10"),
    });
    await prisma.contract.updateMany({
      where: { organizationId: org.orgId, status: "ACTIVE" },
      data: { effectiveTo: day("2027-03-12") },
    });
    at("2027-03-13");

    const { draft, asked, again } = await cancelledAndBilledAgain();

    // 10 and 11 March, of the 31 days to 10 April.
    expect(draft.subtotalPaise).toBe((2 * MONTH_FEE) / 31);
    expect(again.subtotalPaise).toBe(draft.subtotalPaise);
    expect(await lastLines()).toEqual(asked);
  });

  it.each<[string, ResumedLicence]>([
    [
      "of the 31st",
      {
        cycle: "MONTHLY",
        startsAt: "2027-01-31",
        paidUntil: "2027-03-10",
        ends: "2027-03-12",
      },
    ],
    [
      "of the 28th",
      {
        cycle: "MONTHLY",
        startsAt: "2027-01-28",
        paidUntil: "2027-03-10",
        ends: "2027-03-12",
      },
    ],
    [
      "of 29 February",
      {
        cycle: "MONTHLY",
        startsAt: "2028-02-29",
        paidUntil: "2028-03-10",
        ends: "2028-03-12",
      },
    ],
    [
      "by the quarter",
      {
        cycle: "QUARTERLY",
        startsAt: "2027-01-15",
        paidUntil: "2027-03-10",
        ends: "2027-04-01",
      },
    ],
    [
      "by the year, from 29 February",
      {
        cycle: "ANNUAL",
        startsAt: "2028-02-29",
        paidUntil: "2029-03-10",
        ends: "2029-04-01",
      },
    ],
    [
      "by the year, into a leap year",
      {
        cycle: "ANNUAL",
        startsAt: "2027-01-15",
        paidUntil: "2027-03-10",
        ends: "2027-04-01",
      },
    ],
    [
      "a period after the days paid ahead",
      {
        cycle: "MONTHLY",
        startsAt: "2027-02-15",
        paidUntil: "2027-03-10",
        runsFrom: "2027-04-10",
        ends: "2027-04-12",
      },
    ],
    [
      "with one whole period and a part unbilled",
      {
        cycle: "MONTHLY",
        startsAt: "2027-02-15",
        paidUntil: "2027-03-10",
        ends: "2027-04-12",
      },
    ],
    [
      "a person, one of them for part of the days",
      {
        cycle: "MONTHLY",
        startsAt: "2027-02-15",
        paidUntil: "2027-03-10",
        ends: "2027-03-14",
        perPerson: true,
      },
    ],
  ])("asks the same once more for a licence %s", async (_label, dates) => {
    const { cycle, startsAt, paidUntil, ends } = dates;
    const start = day(dates.runsFrom ?? paidUntil);
    const end = nextPeriodEnd(start, cycle, istDayOfMonth(day(startsAt)));
    await licence(
      {
        cycle,
        flatFeePaise: MONTH_FEE,
        ...(dates.perPerson && {
          model: "PER_SEAT",
          flatFeePaise: null,
          ratePerSeatPaise: 310_000,
          activeSeatCount: 2,
        }),
        startsAt: day(startsAt),
        currentCycleStart: start,
        currentCycleEnd: end,
        nextInvoiceAt: end,
      },
      { effectiveTo: ends },
    );
    if (dates.perPerson) {
      const program = await prisma.program.create({
        data: {
          contractId,
          type: "LICENSED_SEAT",
          name: "Places",
          coveredPlanTypes: ["CONSULTATION"],
          licensedSeatConfig: {
            create: {
              cycle,
              ratePerSeatPaise: 310_000,
              coveredEngagementsPerCycle: 4,
            },
          },
        },
      });
      for (const from of [startsAt, "2027-03-12"]) {
        const member = await addMember(org.orgId, "MEMBER");
        await seedSeat(program.id, member.membershipId, {
          periodStart: day(from),
          periodEnd: day("2027-04-15"),
          createdAt: day(from),
        });
      }
    }
    await billByHand(startsAt, paidUntil, 1);
    if (dates.runsFrom) await billByHand(paidUntil, dates.runsFrom, 1);
    at(ends);
    vi.setSystemTime(new Date(Date.now() + 86_400_000));

    const { draft, asked, again } = await cancelledAndBilledAgain();

    expect(draft.billingCycleStart).toEqual(start);
    expect(again.subtotalPaise).toBe(draft.subtotalPaise);
    expect(await lastLines()).toEqual(asked);
  });
});

describe("a monthly licence of the 31st whose term ends in February", () => {
  runAsRegisteredPlatform();

  const byHand = async () => {
    const res = await supersede(
      jsonRequest("POST", { reason: "RENEWAL", licenceBillPaise: 36_580_000 }),
      params(),
    );
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  };

  it("keeps the day it began on when renewed by hand past days already invoiced", async () => {
    await licence(
      {
        ...MONTHLY,
        startsAt: day("2027-01-31"),
        currentCycleStart: day("2027-01-31"),
        currentCycleEnd: day("2027-02-28"),
        nextInvoiceAt: day("2027-02-28"),
      },
      { effectiveTo: "2027-02-28" },
    );
    await billByHand("2027-02-28", "2027-04-30", 1);
    at("2027-03-01");
    const res = await supersede(
      jsonRequest("POST", { reason: "RENEWAL", licenceBillPaise: 36_580_000 }),
      params(),
    );
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(await clock()).toMatchObject({
      currentCycleStart: day("2027-04-30"),
      currentCycleEnd: day("2027-05-31"),
    });
  });

  it.each([
    ["the renewal job", () => runAutoRenewContracts({}), true],
    ["the owner, after it ended", byHand, false],
  ])("costs one fee for the term %s renews", async (_who, renew, autoRenew) => {
    await licence(
      {
        ...MONTHLY,
        startsAt: day("2027-01-31"),
        currentCycleStart: day("2027-01-31"),
        currentCycleEnd: day("2027-02-28"),
        nextInvoiceAt: day("2027-02-28"),
      },
      { effectiveTo: "2027-02-28", autoRenew },
    );
    await prisma.contract.update({
      where: { id: contractId },
      data: { effectiveFrom: day("2027-01-31") },
    });
    at("2027-03-01");
    await renew();
    expect(await clock()).toMatchObject({
      currentCycleStart: day("2027-02-28"),
      currentCycleEnd: day("2027-03-31"),
      endsAt: day("2027-03-31"),
    });
    at("2027-04-01");
    await everyJob();
    expect(await subtotals()).toEqual([MONTH_FEE, MONTH_FEE]);
  });
});

it("refuses an invoice whose last licence day is before its first", async () => {
  await licence(MONTHLY);
  await expect(billByHand("2027-01-20", "2027-01-10", 1)).rejects.toMatchObject(
    {
      code: "LICENCE_DAYS_OUT_OF_ORDER",
    },
  );
  expect(await invoices()).toEqual([]);
});

describe("while no GST invoice can be issued", () => {
  runAsUnregisteredPlatform();

  it("leaves an ended term open and blocking, to be billed once it can be", async () => {
    await licence();
    at("2028-01-02");
    await runExpireContracts({});
    await runGenerateSubscriptionInvoices({});
    expect(await invoices()).toEqual([]);
    expect(await blockers()).toEqual(["LICENCE_PERIOD_NOT_INVOICED"]);

    vi.stubEnv("PLATFORM_GSTIN", REGISTERED_TEST_GSTIN);
    try {
      await runGenerateSubscriptionInvoices({});
      await runGenerateSubscriptionInvoices({});
      expect(await subtotals()).toEqual([YEAR_FEE]);
      expect(await blockers()).toEqual(["INVOICE_UNPAID"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("carries the billing clock across a renewal instead of dropping the period", async () => {
    await licence({}, { autoRenew: true });
    at("2028-01-02");
    await runAutoRenewContracts({});
    const after = await clock();
    expect(after.contractId).not.toBe(contractId);
    expect(after).toMatchObject({
      currentCycleStart: day("2027-01-01"),
      nextInvoiceAt: day("2028-01-01"),
    });
  });
});
