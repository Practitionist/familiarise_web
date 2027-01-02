/**
 * A place on a per-person licence that ends partway through a period is billed
 * once for the days it was held, whichever door ended it, and an organisation
 * can't close while licence days are unbilled.
 */
import "../../fixtures/erasure-vendors-succeed";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runAdvanceProgramCycles } from "../../../jobs/billing/advance-program-cycles";
import { runGenerateSubscriptionInvoices } from "../../../jobs/billing/generate-subscription-invoices";
import { runAutoRenewContracts } from "../../../jobs/contracts/auto-renew-contracts";
import { runExpireContracts } from "../../../jobs/contracts/expire-contracts";
import { POST as deactivate } from "../../../app/api/admin/organizations/[orgId]/verify/route";
import { POST as raiseInvoice } from "../../../app/api/admin/organizations/[orgId]/invoices/route";
import { POST as issueInvoice } from "../../../app/api/admin/organizations/[orgId]/invoices/[invoiceId]/issue/route";
import { POST as notePayment } from "../../../app/api/admin/organizations/[orgId]/invoices/[invoiceId]/payments/route";
import { DELETE as closeOrg } from "../../../app/api/organizations/[orgId]/route";
import {
  GET as readContract,
  PATCH as changeContract,
} from "../../../app/api/organizations/[orgId]/contracts/[contractId]/route";
import { POST as replaceContract } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { PATCH as changeProgram } from "../../../app/api/organizations/[orgId]/programs/[programId]/route";
import {
  DELETE as deletePlace,
  PATCH as changePlace,
} from "../../../app/api/organizations/[orgId]/programs/[programId]/assignments/[assignmentId]/route";
import { POST as assign } from "../../../app/api/organizations/[orgId]/programs/[programId]/assignments/route";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/programs/[programId]/supersede/route";
import {
  istDateKey,
  istDayStart,
  istDayStartOfKey,
} from "../../../lib/compliance/ist-period";
import { scrubUser } from "../../../lib/compliance/erasure/scrub-user";
import { removeMember } from "../../../lib/enterprise/member-removal";
import { createOrgInvoice } from "../../../lib/payments/billing/create-org-invoice";
import prisma from "../../../lib/prisma";
import { readOrgDetail } from "../../../lib/backoffice/org-detail";
import {
  runAsRegisteredPlatform,
  runAsUnregisteredPlatform,
} from "../../fixtures/gst-registered";
import { raceBehindLock, seedUser, waitForLockWaiters } from "../seed";
import {
  addMember,
  jsonRequest,
  seedSeat,
  seedSponsorOrg,
  type SponsorOrg,
} from "./harness-sponsor";

const access: {
  member: { id: string; role: "OWNER"; userId: string };
  org: object;
} = vi.hoisted(() => ({
  member: { id: "", role: "OWNER", userId: "" },
  org: {},
}));
const operator = vi.hoisted(() => ({ id: "" }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async () => ({
    error: null,
    session: {
      user: { id: access.member.userId, timezone: "Asia/Kolkata", name: "O" },
    },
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
vi.mock("../../../lib/stream/org-access-revocation", () => ({
  revokeMemberStreamAccess: vi.fn(async () => ({
    complete: true,
    failures: [],
  })),
}));
/** What a door does after its commit, run only by a test that asks. */
const afterCommit = vi.hoisted(() => [] as (() => unknown)[]);
vi.mock("../../../lib/api/after-safe", () => ({
  scheduleAfter: async (job: () => unknown) => {
    afterCommit.push(job);
  },
}));

/** The billing account whose places can't be read, to stand in for a failed read. */
const failReadsOf = vi.hoisted(() => ({ current: null as string | null }));
vi.mock("../../../lib/payments/billing/licence-places", async (original) => {
  const real =
    await original<
      typeof import("../../../lib/payments/billing/licence-places")
    >();
  return {
    ...real,
    licencePlaces: vi.fn(
      async (...args: Parameters<typeof real.licencePlaces>) => {
        const [, sub] = args;
        if (
          failReadsOf.current !== null &&
          "billingAccountId" in sub &&
          sub.billingAccountId === failReadsOf.current
        ) {
          throw new Error("read failed");
        }
        return real.licencePlaces(...args);
      },
    ),
  };
});

const day = (key: string) => istDayStartOfKey(key)!;
/** Ten in the morning in India on that day; only Date is faked. */
const at = (key: string) =>
  vi.setSystemTime(new Date(day(key).getTime() + 10 * 60 * 60 * 1000));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at("2027-01-13");
});
afterEach(() => vi.useRealTimers());

/** ₹3,100 a person a month: ₹100 a day in January. */
const RATE = 310_000;
const A_DAY = 10_000;

let org: SponsorOrg;
let contractId: string;
let programId: string;

async function licensedOrg(
  terms: { model: "FLAT_FEE" | "PER_SEAT"; seats?: number },
  { effectiveTo = "2027-12-31", autoRenew = true } = {},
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
  access.member = {
    id: org.owner.membershipId,
    role: "OWNER",
    userId: org.owner.userId,
  };
  access.org = await prisma.organization.findUniqueOrThrow({
    where: { id: org.orgId },
  });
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
          model: terms.model,
          cycle: "MONTHLY",
          activeSeatCount: terms.seats ?? 0,
          ...(terms.model === "PER_SEAT"
            ? { ratePerSeatPaise: RATE }
            : { flatFeePaise: RATE }),
          currentCycleStart: day("2027-01-01"),
          currentCycleEnd: day("2027-02-01"),
          nextInvoiceAt: day("2027-02-01"),
          startsAt: day("2027-01-01"),
          endsAt: day(effectiveTo),
        },
      },
    },
    select: { id: true },
  });
  contractId = contract.id;
  const program = await prisma.program.create({
    data: {
      contractId,
      type: "LICENSED_SEAT",
      name: "Places",
      coveredPlanTypes: ["CONSULTATION"],
      licensedSeatConfig: {
        create: {
          cycle: "MONTHLY",
          ratePerSeatPaise: RATE,
          coveredEngagementsPerCycle: 4,
        },
      },
    },
    select: { id: true },
  });
  programId = program.id;
}

/** A per-person licence with two people on it since 1 January; returns the first one's place. */
async function twoPeople(options?: Parameters<typeof licensedOrg>[1]) {
  await licensedOrg({ model: "PER_SEAT", seats: 2 }, options);
  const dates = {
    periodStart: day("2027-01-01"),
    periodEnd: day("2027-02-01"),
    createdAt: day("2027-01-01"),
  };
  const first = await addMember(org.orgId, "MEMBER");
  const second = await addMember(org.orgId, "MEMBER");
  return {
    first: {
      ...first,
      placeId: await seedSeat(programId, first.membershipId, dates),
    },
    second: {
      ...second,
      placeId: await seedSeat(programId, second.membershipId, dates),
    },
  };
}

/** One more person, counted, on a place that starts on 20 January. */
async function notStarted() {
  const person = await addMember(org.orgId, "MEMBER");
  const placeId = await seedSeat(programId, person.membershipId, {
    periodStart: day("2027-01-20"),
    periodEnd: day("2027-02-20"),
  });
  await prisma.billingSubscription.update({
    where: { billingAccountId: org.billingAccountId },
    data: { activeSeatCount: { increment: 1 } },
  });
  return { ...person, placeId };
}

const place = (assignmentId: string) => ({
  params: Promise.resolve({ orgId: org.orgId, programId, assignmentId }),
});
const assignAgain = (
  orgMembershipId: string,
  from: string,
  until = "2027-02-01",
  onProgram = programId,
) =>
  assign(
    jsonRequest("POST", {
      orgMembershipId,
      periodStart: day(from),
      periodEnd: day(until),
    }),
    { params: Promise.resolve({ orgId: org.orgId, programId: onProgram }) },
  );
const placeOf = (orgMembershipId: string, from: string) =>
  prisma.programAssignment.findFirstOrThrow({
    where: { programId, orgMembershipId, periodStart: day(from) },
  });
/** A second program on the same contract. */
const anotherProgram = async () =>
  (
    await prisma.program.create({
      data: {
        contractId,
        type: "LICENSED_SEAT",
        name: "More places",
        coveredPlanTypes: ["WEBINAR"],
        licensedSeatConfig: {
          create: { cycle: "MONTHLY", ratePerSeatPaise: RATE },
        },
      },
      select: { id: true },
    })
  ).id;
const cancel = (id: string) =>
  changePlace(jsonRequest("PATCH", { cancel: true }), place(id));
const remove = (id: string) => deletePlace(jsonRequest("DELETE"), place(id));
const setDates = (id: string, dates: { from?: string; until?: string }) =>
  changePlace(
    jsonRequest("PATCH", {
      ...(dates.from && { periodStart: day(dates.from) }),
      ...(dates.until && { periodEnd: day(dates.until) }),
    }),
    place(id),
  );
const bill = () => runGenerateSubscriptionInvoices({});
const invoices = () =>
  prisma.organizationInvoice.findMany({
    where: { organizationId: org.orgId },
    // The frozen clock can date two alike.
    orderBy: [{ createdAt: "asc" }, { billingCycleStart: "asc" }],
    include: { lineItems: { orderBy: { position: "asc" } } },
  });
const subtotals = async () =>
  (await invoices()).map((row) => Number(row.subtotalPaise));
const clock = () =>
  prisma.billingSubscription.findUniqueOrThrow({
    where: { billingAccountId: org.billingAccountId },
  });
const contract = () => ({
  params: Promise.resolve({ orgId: org.orgId, contractId }),
});
const shownBill = async () =>
  (await (await readContract(jsonRequest("GET"), contract())).json())
    .licenceBill;
const endContract = (body: object = {}) =>
  changeContract(
    jsonRequest("PATCH", { status: "TERMINATED", ...body }),
    contract(),
  );
const orgParams = () => ({
  params: Promise.resolve({ orgId: org.orgId }),
});
const close = () => closeOrg(jsonRequest("DELETE"), orgParams());
const closeByUs = () =>
  deactivate(
    jsonRequest("POST", { action: "DEACTIVATE", reason: "Asked to close" }),
    orgParams(),
  );
const suspend = () =>
  deactivate(
    jsonRequest("POST", { action: "SUSPEND", reason: "Under review" }),
    orgParams(),
  );
/** The admin's own door, as the invoice window sends it. */
const raise = (
  days: { from?: string; to?: string; contract?: string } = {},
  unitPrice = 120_000,
) =>
  raiseInvoice(
    jsonRequest("POST", {
      items: [{ description: "Licence", quantity: 1, unitPrice }],
      dueDate: day("2027-03-01").toISOString(),
      issueImmediately: true,
      reason: "Settling before closing",
      ...(days.from && {
        contractId: days.contract ?? contractId,
        billingCycleStart: day(days.from).toISOString(),
        billingCycleEnd: day(days.to!).toISOString(),
      }),
    }),
    orgParams(),
  );
const issue = (invoiceId: string) =>
  issueInvoice(jsonRequest("POST", { reason: "Settling before closing" }), {
    params: Promise.resolve({ orgId: org.orgId, invoiceId }),
  });
const orgStatus = async () =>
  (await prisma.organization.findUniqueOrThrow({ where: { id: org.orgId } }))
    .status;
const pay = () =>
  prisma.organizationInvoice.updateMany({
    where: { organizationId: org.orgId, status: "ISSUED" },
    data: { status: "PAID", paidAt: new Date() },
  });
const billByHand = (
  from: string,
  to: string,
  issueImmediately = true,
  unitPrice = 5_000,
) =>
  prisma.$transaction((tx) =>
    createOrgInvoice(tx, {
      orgId: org.orgId,
      actorOrgMembershipId: org.owner.membershipId,
      input: {
        contractId,
        items: [{ description: "Licence", quantity: 1, unitPrice }],
        dueDate: day("2027-04-01"),
        billingCycleStart: day(from),
        billingCycleEnd: day(to),
        issueImmediately,
      },
    }),
  );

/** An invoice for something other than the licence, so the organisation's number series exists. */
const billByHandOffLicence = async () => {
  await raiseInvoice(
    jsonRequest("POST", {
      items: [{ description: "Workshop", quantity: 1, unitPrice: 5_000 }],
      dueDate: day("2027-03-01").toISOString(),
      issueImmediately: true,
      reason: "A workshop",
    }),
    orgParams(),
  );
  return (await invoices())[0].id;
};

describe("a place that ends partway through a period", () => {
  runAsRegisteredPlatform();

  it("bills the 12 days used once, beside the person who stayed", async () => {
    const { first } = await twoPeople();
    expect((await cancel(first.placeId)).status).toBe(200);
    expect(await invoices()).toEqual([]);

    at("2027-02-01");
    await bill();
    await bill();

    const [january, ...others] = await invoices();
    expect(others).toEqual([]);
    expect(january.lineItems).toMatchObject([
      { quantity: 1, unitPricePaise: RATE },
      { quantity: 1, unitPricePaise: 12 * A_DAY },
    ]);
    expect(january.lineItems[1].description).toContain(
      "1 person who joined or left partway, 12 seat-days of a 31-day period",
    );

    at("2027-03-01");
    await bill();
    // February bills the one person left, and nothing of the ended place.
    expect(await subtotals()).toEqual([RATE + 12 * A_DAY, RATE]);
  });

  it("bills the days once when everyone has left", async () => {
    const { first, second } = await twoPeople();
    await cancel(first.placeId);
    at("2027-01-21");
    await cancel(second.placeId);
    at("2027-02-01");
    await bill();
    await bill();
    expect(await subtotals()).toEqual([(12 + 20) * A_DAY]);
    expect((await invoices())[0].lineItems).toHaveLength(1);
    expect(await clock()).toMatchObject({
      activeSeatCount: 0,
      currentCycleStart: day("2027-02-01"),
    });
  });

  it("bills once when the cancel is sent twice, and when two arrive together", async () => {
    const { first, second } = await twoPeople();
    expect((await cancel(first.placeId)).status).toBe(200);
    at("2027-01-16");
    expect((await cancel(first.placeId)).status).toBe(409);
    const together = await Promise.all([
      cancel(second.placeId),
      cancel(second.placeId),
    ]);
    expect(together.map((r) => r.status).sort()).toEqual([200, 409]);

    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([(12 + 15) * A_DAY]);
    expect((await clock()).activeSeatCount).toBe(0);
  });

  it("bills each day once whichever of a cancel and the billing job commits first", async () => {
    for (let round = 0; round < 4; round += 1) {
      at("2027-02-01");
      const { first } = await twoPeople();
      const [cancelled] = await Promise.all([cancel(first.placeId), bill()]);
      expect(cancelled.status).toBe(200);
      // The losing run leaves the period for the next one.
      await bill();
      expect(await subtotals()).toEqual([2 * RATE]);

      at("2027-03-01");
      await bill();
      expect(await subtotals()).toEqual([2 * RATE, RATE]);
    }
  });

  it("bills a person given a new place in the same period for the days of each, and not between", async () => {
    const { first } = await twoPeople();
    await cancel(first.placeId);
    at("2027-01-20");
    const again = await assign(
      jsonRequest("POST", {
        orgMembershipId: first.membershipId,
        periodStart: day("2027-01-20"),
        periodEnd: day("2027-03-01"),
      }),
      { params: Promise.resolve({ orgId: org.orgId, programId }) },
    );
    expect(again.status).toBeLessThan(300);
    at("2027-02-01");
    await bill();
    // 1 to 12 January, then 20 to 31.
    expect(await subtotals()).toEqual([RATE + (12 + 12) * A_DAY]);
  });

  it.each([
    [
      "an owner removes the member",
      (m: { membershipId: string }) =>
        removeMember({
          orgId: org.orgId,
          memberId: m.membershipId,
          actor: { orgMembershipId: org.owner.membershipId, role: "OWNER" },
          actorUserId: org.owner.userId,
          force: true,
        }),
    ],
    [
      "the member leaves",
      (m: { membershipId: string; userId: string }) =>
        removeMember({
          orgId: org.orgId,
          memberId: m.membershipId,
          actor: {
            kind: "self",
            orgMembershipId: m.membershipId,
            role: "MEMBER",
          },
          actorUserId: m.userId,
          force: false,
          releaseActiveSeats: true,
        }),
    ],
    [
      "the member's account is erased",
      (m: { userId: string }) => scrubUser(prisma, m.userId),
    ],
  ])("bills the days used once when %s", async (_door, end) => {
    const { first } = await twoPeople();
    // A second place, still to start, ends with the first and is billed nothing.
    await seedSeat(programId, first.membershipId, {
      periodStart: day("2027-02-01"),
      periodEnd: day("2027-03-01"),
    });
    await prisma.billingSubscription.update({
      where: { billingAccountId: org.billingAccountId },
      data: { activeSeatCount: 3 },
    });
    await end(first);
    expect((await clock()).activeSeatCount).toBe(1);
    at("2027-02-01");
    await bill();
    at("2027-03-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + 12 * A_DAY, RATE]);
  });

  it("does not carry on a removed member's place whose period had just ended", async () => {
    const { first } = await twoPeople();
    at("2027-02-01");
    await bill();
    await removeMember({
      orgId: org.orgId,
      memberId: first.membershipId,
      actor: { orgMembershipId: org.owner.membershipId, role: "OWNER" },
      actorUserId: org.owner.userId,
      force: true,
    });
    await runAdvanceProgramCycles({});
    expect(
      await prisma.programAssignment.count({
        where: { orgMembershipId: first.membershipId, status: "ACTIVE" },
      }),
    ).toBe(0);
    at("2027-03-01");
    await bill();
    expect(await subtotals()).toEqual([2 * RATE, RATE]);
  });

  it.each([true, false])(
    "bills the days used once when the program is replaced, then cancelled (dates kept: %s)",
    async (carryOverCyclePeriod) => {
      await twoPeople();
      const program = {
        params: Promise.resolve({ orgId: org.orgId, programId }),
      };
      const replaced = await supersede(
        jsonRequest("POST", { carryOverCyclePeriod }),
        program,
      );
      expect(replaced.status).toBe(201);
      const next: string = (await replaced.json()).program.id;
      at("2027-01-21");
      const ended = await changeProgram(
        jsonRequest("PATCH", { status: "CANCELLED" }),
        { params: Promise.resolve({ orgId: org.orgId, programId: next }) },
      );
      expect(ended.status).toBe(200);
      at("2027-02-01");
      await bill();
      expect(await subtotals()).toEqual([2 * 20 * A_DAY]);
    },
  );

  it("bills every day held once through a chain of replaced programs", async () => {
    await twoPeople();
    const replace = async (id: string) =>
      (
        await (
          await supersede(jsonRequest("POST", {}), {
            params: Promise.resolve({ orgId: org.orgId, programId: id }),
          })
        ).json()
      ).program.id as string;
    let current = await replace(programId);
    at("2027-01-16");
    current = await replace(current);
    at("2027-01-18");
    current = await replace(current);
    at("2027-01-21");
    await changeProgram(jsonRequest("PATCH", { status: "CANCELLED" }), {
      params: Promise.resolve({ orgId: org.orgId, programId: current }),
    });
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([2 * 20 * A_DAY]);
  });

  it("counts a backdated place from the day it was given, through a chain too", async () => {
    await twoPeople();
    const late = await addMember(org.orgId, "MEMBER");
    await assignAgain(late.membershipId, "2027-01-01");
    // Prisma fills `createdAt` in from the faked clock, so the day this runs on doesn't matter.
    expect((await placeOf(late.membershipId, "2027-01-01")).createdAt).toEqual(
      new Date(),
    );
    const pairs = [programId];
    for (const key of ["2027-01-15", "2027-01-17"]) {
      at(key);
      const next = await supersede(jsonRequest("POST", {}), {
        params: Promise.resolve({ orgId: org.orgId, programId: pairs.at(-1)! }),
      });
      pairs.push((await next.json()).program.id);
    }
    at("2027-01-21");
    await changeProgram(jsonRequest("PATCH", { status: "CANCELLED" }), {
      params: Promise.resolve({ orgId: org.orgId, programId: pairs.at(-1)! }),
    });
    at("2027-02-01");
    await bill();
    // Two people from the 1st, one from the 13th, all to the 20th.
    expect(await subtotals()).toEqual([(2 * 20 + 8) * A_DAY]);
  });

  it("bills a place up to its own last day when it is not renewed", async () => {
    const { first } = await twoPeople({ autoRenew: false });
    expect(
      (await setDates(first.placeId, { until: "2027-01-16" })).status,
    ).toBe(200);
    at("2027-01-17");
    await runAdvanceProgramCycles({});
    expect((await clock()).activeSeatCount).toBe(1);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + 15 * A_DAY]);
  });

  it("puts ended places on the contract's last invoice, at the figure shown", async () => {
    const { first, second } = await twoPeople();
    await cancel(first.placeId);
    at("2027-01-16");
    await cancel(second.placeId);
    const shown = await shownBill();
    expect(shown).toMatchObject({
      people: 2,
      subtotalPaise: (12 + 15) * A_DAY,
    });
    expect((await endContract()).status).toBe(409);
    const ended = await endContract({ licenceBillPaise: shown.totalPaise });
    expect(ended.status).toBe(200);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([(12 + 15) * A_DAY]);
  });

  it("bills an ended place on the last period of a term that runs out", async () => {
    const { first } = await twoPeople({ effectiveTo: "2027-02-01" });
    await cancel(first.placeId);
    await prisma.contract.update({
      where: { id: contractId },
      data: { autoRenew: false },
    });
    at("2027-02-02");
    await runExpireContracts({});
    await bill();
    expect(await subtotals()).toEqual([RATE + 12 * A_DAY]);
  });

  it("bills an ended place on the old term when the contract renews by itself", async () => {
    const { first } = await twoPeople({ effectiveTo: "2027-02-01" });
    await cancel(first.placeId);
    at("2027-02-02");
    await runAutoRenewContracts({});
    await bill();
    expect(await subtotals()).toEqual([RATE + 12 * A_DAY]);
    expect((await clock()).contractId).not.toBe(contractId);
  });

  it("bills a day once when a new place on the program overlaps the ended one", async () => {
    const { first } = await twoPeople();
    await cancel(first.placeId);
    at("2027-01-20");
    expect((await assignAgain(first.membershipId, "2027-01-02")).status).toBe(
      201,
    );
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + (12 + 12) * A_DAY]);
  });

  it("bills an overlap once, and no gap, when the overlapping place ends too", async () => {
    const { first } = await twoPeople();
    await cancel(first.placeId);
    at("2027-01-20");
    await assignAgain(first.membershipId, "2027-01-02");
    at("2027-01-25");
    await cancel((await placeOf(first.membershipId, "2027-01-02")).id);
    at("2027-02-01");
    await bill();
    // 1 to 12 January, then 20 to 24: nobody had the days in between.
    expect(await subtotals()).toEqual([RATE + (12 + 5) * A_DAY]);
  });

  it("bills places on two programs apart, for the same days", async () => {
    const { first } = await twoPeople();
    const other = await anotherProgram();
    await assignAgain(first.membershipId, "2027-01-13", "2027-02-01", other);
    const row = await prisma.programAssignment.findFirstOrThrow({
      where: { programId: other },
    });
    at("2027-01-16");
    await cancel(first.placeId);
    await changePlace(jsonRequest("PATCH", { cancel: true }), {
      params: Promise.resolve({
        orgId: org.orgId,
        programId: other,
        assignmentId: row.id,
      }),
    });
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + (15 + 3) * A_DAY]);
  });

  it("doesn't bill the days between a cancel and a new place", async () => {
    const { first } = await twoPeople();
    await cancel(first.placeId);
    at("2027-01-20");
    // The old start would turn the gap into days held, so it has to start anew.
    const old = await assignAgain(first.membershipId, "2027-01-01");
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ code: "ASSIGNMENT_NOT_ACTIVE" });
    expect((await clock()).activeSeatCount).toBe(1);
    expect((await assignAgain(first.membershipId, "2027-01-20")).status).toBe(
      201,
    );
    at("2027-01-22");
    await cancel((await placeOf(first.membershipId, "2027-01-20")).id);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + (12 + 2) * A_DAY]);
  });

  it("brings a place back on its own start the day it was cancelled", async () => {
    const { first } = await twoPeople();
    await cancel(first.placeId);
    expect((await assignAgain(first.membershipId, "2027-01-01")).status).toBe(
      201,
    );
    at("2027-01-16");
    await cancel(first.placeId);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + 15 * A_DAY]);
  });

  it("bills only the held days of a place past its end that no job has closed", async () => {
    const { first } = await twoPeople({ autoRenew: false });
    await setDates(first.placeId, { until: "2027-01-16" });
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + 15 * A_DAY]);
    await runAdvanceProgramCycles({});
    await runAdvanceProgramCycles({});
    expect((await clock()).activeSeatCount).toBe(0);
    at("2027-03-01");
    await bill();
    // The other place ran out with January, so February has nobody to bill.
    expect(await subtotals()).toEqual([RATE + 15 * A_DAY]);
  });

  it("bills nothing for a month in which every place left is past its end", async () => {
    await twoPeople({ autoRenew: false });
    at("2027-02-01");
    await bill();
    at("2027-03-01");
    await bill();
    expect(await subtotals()).toEqual([2 * RATE]);
  });

  it("still bills the whole period for a place past its end that is due to carry on", async () => {
    const { first } = await twoPeople();
    await setDates(first.placeId, { until: "2027-01-16" });
    at("2027-02-01");
    await bill();
    await runAdvanceProgramCycles({});
    expect(await subtotals()).toEqual([2 * RATE]);
    expect((await clock()).activeSeatCount).toBe(2);
  });

  it("bills a period once when the cycle job is months late and makes several at once", async () => {
    await twoPeople();
    at("2027-02-01");
    await bill();
    at("2027-03-01");
    await bill();
    // Both months are made on 2 April, a run each.
    at("2027-04-02");
    await runAdvanceProgramCycles({});
    await runAdvanceProgramCycles({});
    await runAdvanceProgramCycles({});
    await bill();
    await bill();
    expect(await subtotals()).toEqual([2 * RATE, 2 * RATE, 2 * RATE]);
    expect((await clock()).currentCycleStart).toEqual(day("2027-04-01"));
  });

  it("bills nothing for the days before someone joined when theirs were invoiced by hand", async () => {
    await licensedOrg({ model: "PER_SEAT", seats: 1 });
    const person = await addMember(org.orgId, "MEMBER");
    await seedSeat(programId, person.membershipId, {
      periodStart: day("2027-01-10"),
      periodEnd: day("2027-02-10"),
      createdAt: day("2027-01-10"),
    });
    at("2027-01-31");
    await billByHand("2027-01-10", "2027-02-01", true, 22 * A_DAY);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([22 * A_DAY]);
    expect((await clock()).currentCycleStart).toEqual(day("2027-02-01"));
  });

  it("bills unchanged places as before", async () => {
    await twoPeople();
    at("2027-02-01");
    await runAdvanceProgramCycles({});
    await bill();
    at("2027-03-01");
    await runAdvanceProgramCycles({});
    await bill();
    const [january, february] = await invoices();
    expect(january.lineItems).toMatchObject([
      { quantity: 2, unitPricePaise: RATE },
    ]);
    expect(february.lineItems).toMatchObject([
      { quantity: 2, unitPricePaise: RATE },
    ]);
  });
});

describe("a person who joins partway through a period", () => {
  runAsRegisteredPlatform();

  /** ₹600.00 a person a month. */
  const MONTH = 60_000;
  beforeEach(async () => {
    at("2027-01-01");
    await licensedOrg({ model: "PER_SEAT" });
    await prisma.billingSubscription.update({
      where: { billingAccountId: org.billingAccountId },
      data: { ratePerSeatPaise: MONTH },
    });
  });
  const join = async (on: string, until = "2027-04-01") => {
    at(on);
    const person = await addMember(org.orgId, "MEMBER");
    const res = await assignAgain(person.membershipId, on, until);
    expect(res.status).toBeLessThan(300);
    return placeOf(person.membershipId, on);
  };

  it("pays for the days from the one they join on, then whole months", async () => {
    await join("2027-01-16");
    at("2027-02-01");
    await bill();
    at("2027-03-01");
    await bill();
    // 16 of January's 31 days.
    expect(await subtotals()).toEqual([30_968, MONTH]);
    const [january] = await invoices();
    expect(january.lineItems[0].description).toContain(
      "1 person who joined or left partway, 16 seat-days of a 31-day period",
    );
  });

  it("is billed beside those there all month, and one who leaves, on one rule", async () => {
    await join("2027-01-01");
    const leaver = await join("2027-01-01");
    await join("2027-01-16");
    at("2027-01-16");
    await cancel(leaver.id);
    at("2027-02-01");
    await bill();
    // The leaver's 15 days and the joiner's 16 make one month.
    expect((await invoices())[0].lineItems).toMatchObject([
      { quantity: 1, unitPricePaise: MONTH },
      { quantity: 1, unitPricePaise: MONTH },
    ]);
  });

  it("who leaves the same day pays for that day", async () => {
    const place = await join("2027-01-20");
    vi.setSystemTime(Date.now() + 60_000);
    await cancel(place.id);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([1_935]);
  });

  it("is told of the same amount before a contract is ended or renews", async () => {
    await join("2027-01-16");
    at("2027-01-21");
    // Five days, 16 to 20 January; the day it ends is not charged.
    expect(await shownBill()).toMatchObject({
      people: 1,
      subtotalPaise: 9_677,
    });
  });
});

describe("deleting a place, or moving its dates", () => {
  runAsRegisteredPlatform();

  it("deletes a place that hasn't started and bills nothing for it", async () => {
    await twoPeople();
    const later = await notStarted();
    expect((await remove(later.placeId)).status).toBe(204);
    expect((await clock()).activeSeatCount).toBe(2);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([2 * RATE]);
  });

  it("bills nothing for a place cancelled before it starts", async () => {
    await twoPeople();
    const later = await notStarted();
    expect((await cancel(later.placeId)).status).toBe(200);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([2 * RATE]);
  });

  it("refuses to delete a started place, before and after it is cancelled", async () => {
    const { first } = await twoPeople();
    const refused = await remove(first.placeId);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "PLACE_STARTED" });
    await cancel(first.placeId);
    expect((await remove(first.placeId)).status).toBe(409);
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + 12 * A_DAY]);
  });

  it("refuses dates that drop days already used, and takes later ones", async () => {
    const { first } = await twoPeople();
    for (const dates of [
      { from: "2027-01-20" },
      { until: "2027-01-10" },
    ] as const) {
      const refused = await setDates(first.placeId, dates);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "PLACE_STARTED" });
    }
    expect(
      (await setDates(first.placeId, { until: "2027-01-13" })).status,
    ).toBe(200);
    const later = await notStarted();
    expect((await setDates(later.placeId, { from: "2027-01-25" })).status).toBe(
      200,
    );
    const early = await setDates(later.placeId, { from: "2027-01-12" });
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ code: "PLACE_START_PAST" });
    expect((await setDates(later.placeId, { from: "2027-01-13" })).status).toBe(
      200,
    );
  });

  it("refuses to lengthen a place that ended on an earlier day", async () => {
    const { first } = await twoPeople({ autoRenew: false });
    await setDates(first.placeId, { until: "2027-01-16" });
    at("2027-01-20");
    const refused = await setDates(first.placeId, { until: "2027-02-01" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "PLACE_OVER" });
    at("2027-02-01");
    await bill();
    expect(await subtotals()).toEqual([RATE + 15 * A_DAY]);
  });
});

describe("a period nobody held a place in", () => {
  runAsRegisteredPlatform();

  /** Both people leave on 13 January and January is billed. */
  async function everyoneLeft(options?: Parameters<typeof licensedOrg>[1]) {
    const people = await twoPeople(options);
    await cancel(people.first.placeId);
    await cancel(people.second.placeId);
    at("2027-02-01");
    await bill();
    return people;
  }
  const JANUARY = 2 * 12 * A_DAY;
  const billDaily = async (...keys: string[]) => {
    for (const key of keys) {
      at(key);
      await bill();
    }
  };

  it("passes unbilled, one after another, and the next person pays from the day they join", async () => {
    await everyoneLeft();
    await billDaily("2027-03-01", "2027-04-01");
    expect((await clock()).currentCycleStart).toEqual(day("2027-04-01"));
    at("2027-04-10");
    const joiner = await addMember(org.orgId, "MEMBER");
    await assignAgain(joiner.membershipId, "2027-04-10", "2027-06-01");
    await billDaily("2027-05-01");
    // 10 to 30 April: 21 of 30 days.
    expect(await subtotals()).toEqual([JANUARY, 217_000]);
    const [, april] = await invoices();
    expect(april).toMatchObject({
      billingCycleStart: day("2027-04-01"),
      billingCycleEnd: day("2027-05-01"),
    });
  });

  it("isn't billed to someone who joined before any job ran", async () => {
    await everyoneLeft();
    at("2027-05-10");
    const joiner = await addMember(org.orgId, "MEMBER");
    await assignAgain(joiner.membershipId, "2027-05-10", "2027-07-01");
    // One period a run: February, March and April pass, then May is billed.
    await billDaily("2027-06-01", "2027-06-01", "2027-06-01", "2027-06-01");
    await bill();
    // 10 to 31 May.
    expect(await subtotals()).toEqual([JANUARY, 22 * A_DAY]);
    expect(await clock()).toMatchObject({
      currentCycleStart: day("2027-06-01"),
      currentCycleEnd: day("2027-07-01"),
    });
  });

  it("isn't billed when someone joins while the job runs", async () => {
    for (let round = 0; round < 4; round += 1) {
      at("2027-01-13");
      await everyoneLeft();
      at("2027-03-01");
      const joiner = await addMember(org.orgId, "MEMBER");
      const [joined] = await Promise.all([
        assignAgain(joiner.membershipId, "2027-03-01", "2027-05-01"),
        bill(),
      ]);
      expect(joined.status).toBe(201);
      await bill();
      expect(await subtotals()).toEqual([JANUARY]);
      await billDaily("2027-04-01");
      expect(await subtotals()).toEqual([JANUARY, RATE]);
    }
  });

  it("isn't billed by a change of fee or an end that crosses several", async () => {
    await everyoneLeft();
    at("2027-04-10");
    const joiner = await addMember(org.orgId, "MEMBER");
    await assignAgain(joiner.membershipId, "2027-04-10", "2027-06-01");
    await pay();
    at("2027-04-16");
    await cancel((await placeOf(joiner.membershipId, "2027-04-10")).id);
    const shown = await shownBill();
    // Six of April's thirty days.
    expect(shown.subtotalPaise).toBe(RATE / 5);
    expect(
      (await endContract({ licenceBillPaise: shown.totalPaise })).status,
    ).toBe(200);
    expect(await subtotals()).toEqual([JANUARY, RATE / 5]);
  });

  it("passes when the term ends in it, and leaves nothing open", async () => {
    await everyoneLeft({ effectiveTo: "2027-02-15", autoRenew: false });
    at("2027-02-16");
    await runExpireContracts({});
    await bill();
    expect(await subtotals()).toEqual([JANUARY]);
    expect((await clock()).currentCycleStart).toEqual(day("2027-02-15"));
  });

  it("passes when the contract is ended by hand in it", async () => {
    await everyoneLeft();
    await pay();
    at("2027-02-10");
    expect((await endContract()).status).toBe(200);
    expect(await subtotals()).toEqual([JANUARY]);
    expect(istDayStart((await clock()).currentCycleStart)).toEqual(
      day("2027-02-10"),
    );
  });

  it("leaves days an invoice raised by hand covers alone", async () => {
    await everyoneLeft();
    await billByHand("2027-02-01", "2027-02-11");
    at("2027-03-05");
    const joiner = await addMember(org.orgId, "MEMBER");
    await assignAgain(joiner.membershipId, "2027-03-05", "2027-05-01");
    await bill();
    expect(await subtotals()).toEqual([JANUARY, 5_000]);
    await billDaily("2027-04-01");
    // 5 to 31 March.
    expect(await subtotals()).toEqual([JANUARY, 5_000, 27 * A_DAY]);
  });

  it("sends no renewal reminder, until someone is on the licence", async () => {
    await everyoneLeft();
    at("2027-02-25");
    await bill();
    expect((await clock()).renewalReminderSentAt).toBeNull();
    const joiner = await addMember(org.orgId, "MEMBER");
    await assignAgain(joiner.membershipId, "2027-02-25", "2027-05-01");
    await bill();
    expect((await clock()).renewalReminderSentAt).not.toBeNull();
  });

  it("keeps a licence of the 31st on its day", async () => {
    await twoPeople();
    await prisma.programAssignment.updateMany({
      where: { programId },
      data: { status: "CANCELLED", periodEnd: day("2027-01-01") },
    });
    await prisma.billingSubscription.update({
      where: { billingAccountId: org.billingAccountId },
      data: {
        activeSeatCount: 0,
        startsAt: day("2026-12-31"),
        currentCycleStart: day("2027-01-31"),
        currentCycleEnd: day("2027-02-28"),
        nextInvoiceAt: day("2027-02-28"),
      },
    });
    await billDaily("2027-02-28", "2027-03-31");
    expect(await clock()).toMatchObject({
      currentCycleStart: day("2027-03-31"),
      currentCycleEnd: day("2027-04-30"),
    });
    expect(await invoices()).toEqual([]);
  });
});

describe("two changes to one place at once", () => {
  runAsRegisteredPlatform();

  it("refuses dates checked against a start another change has moved", async () => {
    await twoPeople();
    const later = await notStarted();
    // Both read the place before either writes.
    let release!: () => void;
    const parked = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => (reached = resolve));
    const mover = prisma.$transaction(async (tx) => {
      await tx.programAssignment.update({
        where: { id: later.placeId },
        data: { periodStart: day("2027-01-05") },
      });
      reached();
      await parked;
    });
    await holding;
    const stale = setDates(later.placeId, { until: "2027-02-10" });
    const stopping = cancel(later.placeId);
    await waitForLockWaiters(2);
    release();
    await mover;

    const answer = await stale;
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({ code: "ASSIGNMENT_CHANGED" });
    expect((await stopping).status).toBe(409);
    expect(
      await prisma.programAssignment.findUniqueOrThrow({
        where: { id: later.placeId },
      }),
    ).toMatchObject({
      status: "ACTIVE",
      periodStart: day("2027-01-05"),
      periodEnd: day("2027-02-20"),
    });
  });
});

describe("the billing run", () => {
  runAsRegisteredPlatform();

  it.each<[string, () => Promise<unknown>]>([
    ["the licence job", bill],
    [
      "an invoice raised by hand",
      () => raise({ from: "2027-01-01", to: "2027-02-01" }),
    ],
  ])(
    "starts %s again when the database stops it in a deadlock",
    async (_label, write) => {
      await licensedOrg({ model: "FLAT_FEE" });
      const first = await billByHandOffLicence();
      at("2027-02-02");
      let racing: Promise<unknown> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "OrgInvoiceCounter" WHERE "organizationId" = ${org.orgId}::uuid FOR UPDATE`;
          racing = write();
          await waitForLockWaiters(1);
          // It holds the licence and waits for the number; this waits the other way round.
          await tx.$queryRaw`SELECT 1 FROM "BillingSubscription" WHERE "billingAccountId" = ${org.billingAccountId}::uuid FOR UPDATE`;
        },
        { timeout: 20_000 },
      );
      await racing;
      expect(
        (await invoices())
          .filter(({ id }) => id !== first)
          .map((i) => i.status),
      ).toEqual(["ISSUED"]);
    },
  );

  it("goes on to the next organisation when one's days can't be read", async () => {
    const { first, second } = await twoPeople();
    await cancel(first.placeId);
    await cancel(second.placeId);
    const broken = org;
    await twoPeople();
    at("2027-02-01");
    failReadsOf.current = broken.billingAccountId;
    const run = await bill();
    failReadsOf.current = null;
    expect(run.failed).toBe(1);
    expect(await subtotals()).toEqual([2 * RATE]);

    await bill();
    org = broken;
    expect(await subtotals()).toEqual([2 * 12 * A_DAY]);
  });

  it("keeps a renewal reminder for the next run when its total can't be read", async () => {
    await twoPeople();
    at("2027-01-28");
    failReadsOf.current = org.billingAccountId;
    await bill();
    expect((await clock()).renewalReminderSentAt).toBeNull();
    failReadsOf.current = null;
    await bill();
    expect((await clock()).renewalReminderSentAt).not.toBeNull();
  });
});

describe("closing an organisation", () => {
  runAsRegisteredPlatform();

  it.each(["FLAT_FEE", "PER_SEAT"] as const)(
    "is refused to the platform on a %s licence until the days are billed",
    async (model) => {
      if (model === "PER_SEAT") {
        const { first, second } = await twoPeople();
        await cancel(first.placeId);
        await cancel(second.placeId);
      } else await licensedOrg({ model });

      const refused = await closeByUs();
      expect(refused.status).toBe(409);
      const { code, error } = await refused.json();
      expect(code).toBe("LICENCE_DAYS_NOT_BILLED");
      expect(error).toMatch(/1 Jan 2027 to 12 Jan 2027/);
      expect(error).toContain("raise an invoice");
      expect(await orgStatus()).toBe("ACTIVE");

      // The way out it names: an invoice for those days, sent.
      const draft = await billByHand("2027-01-01", "2027-01-13", false);
      expect(await (await closeByUs()).json()).toMatchObject({
        code: "LICENCE_INVOICE_DRAFT",
        error: expect.stringMatching(/purchase order.*address/),
      });
      await prisma.organizationInvoice.updateMany({
        where: { id: draft.invoice.id, status: "DRAFT" },
        data: { status: "ISSUED", issuedAt: new Date() },
      });
      expect((await closeByUs()).status).toBe(200);
      expect(await orgStatus()).toBe("DEACTIVATED");
    },
  );

  it.each(["FLAT_FEE", "PER_SEAT"] as const)(
    "is refused to the owner on a %s licence until ending it has billed the days",
    async (model) => {
      if (model === "PER_SEAT") {
        const { first, second } = await twoPeople();
        await cancel(first.placeId);
        await cancel(second.placeId);
      } else await licensedOrg({ model });
      const refused = await close();
      expect(refused.status).toBe(409);
      expect((await refused.json()).counts).toMatchObject({
        contracts: 1,
        licenceDays: 1,
      });

      const shown = await shownBill();
      expect(
        (await endContract({ licenceBillPaise: shown.totalPaise })).status,
      ).toBe(200);
      const unpaid = await close();
      expect((await unpaid.json()).counts).toEqual({ invoices: 1 });
      await pay();
      expect((await close()).status).toBe(200);
      expect(await orgStatus()).toBe("DEACTIVATED");
    },
  );

  it("is reached for a suspended organisation without reactivating it", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    expect((await suspend()).status).toBe(200);
    const refused = await (await closeByUs()).json();
    expect(refused.code).toBe("LICENCE_DAYS_NOT_BILLED");
    expect(refused.error).not.toContain("eactivate");

    afterCommit.length = 0;
    expect((await raise({ from: "2027-01-01", to: "2027-01-13" })).status).toBe(
      201,
    );
    expect(await orgStatus()).toBe("SUSPENDED");
    expect(await invoices()).toMatchObject([{ status: "ISSUED", contractId }]);
    for (const job of afterCommit) await job();
    const owner = await prisma.user.findUniqueOrThrow({
      where: { id: org.owner.userId },
    });
    expect(
      await prisma.emailOutbox.count({ where: { recipient: owner.email } }),
    ).toBe(1);

    // A transfer can be noted while it is suspended; the rest stays owed, and
    // doesn't hold the platform's closing up.
    const [invoice] = await invoices();
    const noted = await notePayment(
      jsonRequest("POST", {
        utr: `UTR${Date.now()}`,
        amountPaise: 1_000,
        receivedOn: "2027-01-13",
        reason: "Part of it arrived",
      }),
      {
        params: Promise.resolve({ orgId: org.orgId, invoiceId: invoice.id }),
      },
    );
    expect(noted.status).toBe(201);
    expect((await closeByUs()).status).toBe(200);
    expect(await orgStatus()).toBe("DEACTIVATED");
  });

  it("issues a licence draft of a suspended organisation, and no other draft", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    const licence = await billByHand(
      "2027-01-01",
      "2027-01-13",
      false,
      12 * A_DAY,
    );
    const other = await prisma.$transaction((tx) =>
      createOrgInvoice(tx, {
        orgId: org.orgId,
        actorOrgMembershipId: org.owner.membershipId,
        input: {
          items: [{ description: "Workshop", quantity: 1, unitPrice: 5_000 }],
          dueDate: day("2027-04-01"),
          issueImmediately: false,
        },
      }),
    );
    await suspend();
    const refused = await issue(other.invoice.id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: "ORG_NOT_INVOICEABLE" });
    expect((await issue(licence.invoice.id)).status).toBe(200);
    expect(await orgStatus()).toBe("SUSPENDED");
    expect((await closeByUs()).status).toBe(200);
  });

  it("lets a suspended organisation be invoiced for nothing but licence days used", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    const plain = await prisma.contract.create({
      data: {
        organizationId: org.orgId,
        billingAccountId: org.billingAccountId,
        status: "EXPIRED",
        effectiveFrom: day("2026-01-01"),
        effectiveTo: day("2026-12-31"),
      },
    });
    await suspend();
    const answers = [
      await raise(),
      await raise({
        from: "2027-01-01",
        to: "2027-01-13",
        contract: plain.id,
      }),
      await raise({ from: "2027-01-01", to: "2027-01-20" }),
    ];
    expect(answers.map((r) => r.status)).toEqual([409, 409, 409]);
    expect(await invoices()).toEqual([]);
  });

  it("takes from a suspended organisation only the amount its days cost", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    await suspend();
    for (const wrong of [
      await raise({ from: "2027-01-01", to: "2027-01-13" }, 119_999),
      await raise({ from: "2027-01-01", to: "2027-01-13" }, 130_000),
      await raise({ from: "2027-01-01", to: "2027-01-12" }),
    ]) {
      expect(wrong.status).toBe(409);
      const { code, error } = await wrong.json();
      expect(code).toBe("ORG_NOT_INVOICEABLE");
      expect(error).toContain("1 Jan 2027 to 12 Jan 2027 (₹1,200 before GST)");
    }
    expect(await invoices()).toEqual([]);
    // A part of the days is refused at any price, its own included.
    expect(
      (await raise({ from: "2027-01-01", to: "2027-01-06" }, 5 * A_DAY)).status,
    ).toBe(409);
    expect((await raise({ from: "2027-01-01", to: "2027-01-13" })).status).toBe(
      201,
    );
    expect((await closeByUs()).status).toBe(200);
  });

  it("invoices a suspended organisation for no period nobody held a place in", async () => {
    await twoPeople();
    await prisma.programAssignment.updateMany({
      where: { programId },
      data: { status: "CANCELLED", periodEnd: day("2027-01-01") },
    });
    await prisma.billingSubscription.update({
      where: { billingAccountId: org.billingAccountId },
      data: { activeSeatCount: 0 },
    });
    await suspend();
    const refused = await raise({ from: "2027-01-01", to: "2027-01-13" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("owes nothing");
    expect(await invoices()).toEqual([]);
  });

  it("bills once the days of a suspended organisation whose first place began partway", async () => {
    await licensedOrg({ model: "PER_SEAT", seats: 1 });
    const person = await addMember(org.orgId, "MEMBER");
    await seedSeat(programId, person.membershipId, {
      periodStart: day("2027-01-10"),
      periodEnd: day("2027-02-10"),
      createdAt: day("2027-01-10"),
    });
    await suspend();
    // The open days run from the period's first; only the days held cost anything.
    expect((await readOrgDetail(org.orgId))?.openLicence).toEqual([
      {
        from: day("2027-01-01"),
        lastDay: day("2027-01-12"),
        subtotalPaise: 3 * A_DAY,
      },
    ]);
    const part = await raise(
      { from: "2027-01-10", to: "2027-01-13" },
      3 * A_DAY,
    );
    expect(part.status).toBe(409);
    expect((await closeByUs()).status).toBe(409);
    const whole = await raise(
      { from: "2027-01-01", to: "2027-01-13" },
      3 * A_DAY,
    );
    expect(whole.status).toBe(201);
    expect(await subtotals()).toEqual([3 * A_DAY]);
    expect((await closeByUs()).status).toBe(200);
  });

  describe("a licence draft of an organisation that is then suspended", () => {
    const draft = (from = "2027-01-01", to = "2027-01-06") =>
      billByHand(from, to, false, 5 * A_DAY);
    /** Sends it, bills what is left, and closes. */
    async function sendAndClose(invoiceId: string) {
      await suspend();
      expect(await (await closeByUs()).json()).toMatchObject({
        code: expect.stringMatching(/^LICENCE_/),
      });
      expect((await issue(invoiceId)).status).toBe(200);
      const left = (await readOrgDetail(org.orgId))!.openLicence;
      for (const { from, lastDay, subtotalPaise } of left) {
        const to = new Date(lastDay.getTime() + 24 * 60 * 60 * 1000);
        const res = await raise(
          { from: istDateKey(from), to: istDateKey(to) },
          subtotalPaise,
        );
        expect(res.status).toBe(201);
      }
      expect((await closeByUs()).status).toBe(200);
      expect(await orgStatus()).toBe("DEACTIVATED");
    }

    it("is sent, whatever it asks", async () => {
      await licensedOrg({ model: "FLAT_FEE" });
      await sendAndClose((await draft()).invoice.id);
    });

    it("holds a closing up at nothing too, because its days count as invoiced", async () => {
      await licensedOrg({ model: "FLAT_FEE" });
      const { invoice } = await billByHand(
        "2027-01-01",
        "2027-01-13",
        false,
        0,
      );
      await suspend();
      expect(await (await closeByUs()).json()).toMatchObject({
        code: "LICENCE_INVOICE_DRAFT",
      });
      expect((await issue(invoice.id)).status).toBe(200);
      expect((await closeByUs()).status).toBe(200);
    });

    it("is sent after its contract was replaced", async () => {
      await licensedOrg({ model: "FLAT_FEE" });
      const { invoice } = await draft();
      const change = (body: object) =>
        replaceContract(
          jsonRequest("POST", { reason: "AMENDMENT", ...body }),
          contract(),
        );
      expect((await change({ paymentTermsDays: 45 })).status).toBe(201);
      expect((await clock()).contractId).not.toBe(contractId);
      contractId = (await clock()).contractId;
      await sendAndClose(invoice.id);
    });

    it("is sent after its contract ended partway through the period", async () => {
      await licensedOrg({ model: "FLAT_FEE" });
      const { invoice } = await draft();
      const shown = await shownBill();
      expect(
        (await endContract({ licenceBillPaise: shown.totalPaise })).status,
      ).toBe(200);
      await suspend();
      expect((await issue(invoice.id)).status).toBe(200);
      expect((await closeByUs()).status).toBe(200);
    });

    it("is sent after a new licence took over from its contract", async () => {
      await licensedOrg({ model: "FLAT_FEE" });
      const { invoice } = await draft();
      await prisma.contract.update({
        where: { id: contractId },
        data: { status: "EXPIRED", effectiveTo: day("2027-01-06") },
      });
      const next = await prisma.contract.create({
        data: {
          organizationId: org.orgId,
          billingAccountId: org.billingAccountId,
          status: "ACTIVE",
          effectiveFrom: day("2027-01-13"),
        },
      });
      await prisma.billingSubscription.update({
        where: { billingAccountId: org.billingAccountId },
        data: {
          contractId: next.id,
          endsAt: null,
          startsAt: day("2027-01-13"),
          currentCycleStart: day("2027-01-13"),
          currentCycleEnd: day("2027-02-13"),
          nextInvoiceAt: day("2027-02-13"),
        },
      });
      await suspend();
      expect((await issue(invoice.id)).status).toBe(200);
      expect((await closeByUs()).status).toBe(200);
    });

    it("is sent when more people have joined since", async () => {
      await twoPeople();
      const { invoice } = await draft();
      at("2027-02-01");
      await bill();
      const joiner = await addMember(org.orgId, "MEMBER");
      await assignAgain(joiner.membershipId, "2027-02-01", "2027-04-01");
      await sendAndClose(invoice.id);
    });

    it("waits until its days are over", async () => {
      await licensedOrg({ model: "FLAT_FEE" });
      const { invoice } = await draft("2027-01-01", "2027-01-20");
      await suspend();
      expect((await issue(invoice.id)).status).toBe(409);
      at("2027-01-20");
      expect((await issue(invoice.id)).status).toBe(200);
      expect((await closeByUs()).status).toBe(200);
    });

    it("doesn't hold up closing when the organisation never had a licence", async () => {
      await licensedOrg({ model: "FLAT_FEE" });
      await draft();
      await prisma.billingSubscription.delete({
        where: { billingAccountId: org.billingAccountId },
      });
      await suspend();
      expect((await closeByUs()).status).toBe(200);
    });
  });

  it("issues a suspended organisation's drafts for a period the job has passed", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    // By hand for the first days; the job drafts the rest, with no address.
    const mine = await billByHand(
      "2027-01-01",
      "2027-01-13",
      false,
      12 * A_DAY,
    );
    await prisma.organizationTaxInfo.update({
      where: { organizationId: org.orgId },
      data: {
        registeredAddressLine1: null,
        registeredCity: null,
        registeredPostalCode: null,
        registeredCountryCode: null,
      },
    });
    at("2027-02-01");
    await bill();
    await prisma.organizationTaxInfo.update({
      where: { organizationId: org.orgId },
      data: {
        registeredAddressLine1: "1 Test Road",
        registeredCity: "Mumbai",
        registeredPostalCode: "400001",
        registeredCountryCode: "IN",
      },
    });
    await suspend();
    const drafts = await invoices();
    expect(drafts).toMatchObject([
      { id: mine.invoice.id, status: "DRAFT" },
      { status: "DRAFT", autoGenerated: true, subtotalPaise: 19 * A_DAY },
    ]);
    for (const draft of drafts) {
      expect((await issue(draft.id)).status).toBe(200);
    }
    expect((await closeByUs()).status).toBe(200);
  });

  it("shows an admin what a suspended organisation's licence owes, and nobody else's", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    expect((await readOrgDetail(org.orgId))?.openLicence).toEqual([]);
    await suspend();
    expect((await readOrgDetail(org.orgId))?.openLicence).toEqual([
      {
        from: day("2027-01-01"),
        lastDay: day("2027-01-12"),
        subtotalPaise: 12 * A_DAY,
      },
    ]);
  });

  it.each(["SUSPENDED", "ACTIVE"] as const)(
    "leaves no invoice on a closed organisation when both arrive together (%s)",
    async (status) => {
      await licensedOrg({ model: "FLAT_FEE" });
      if (status === "SUSPENDED") await suspend();
      // Every day is billed, so the closing would go through.
      await billByHand("2027-01-01", "2027-01-13");
      const other = () =>
        raiseInvoice(
          jsonRequest("POST", {
            items: [{ description: "Workshop", quantity: 1, unitPrice: 5_000 }],
            dueDate: day("2027-03-01").toISOString(),
            issueImmediately: false,
            reason: "A second invoice",
          }),
          orgParams(),
        );
      const before = (await invoices()).length;
      const answers = await raceBehindLock(
        Prisma.sql`SELECT 1 FROM "BillingSubscription" WHERE "billingAccountId" = ${org.billingAccountId}::uuid FOR UPDATE`,
        [closeByUs, other],
      );
      const [closed, raised] = answers.map((a) =>
        a.status === "fulfilled" ? a.value.status : 0,
      );
      expect(closed).toBe(200);
      expect(await orgStatus()).toBe("DEACTIVATED");
      const kept = (await invoices()).length - before;
      // Written before the closing or refused after it, never written into it.
      expect([raised, kept]).toEqual(raised === 201 ? [201, 1] : [409, 0]);
      expect(await (await other()).json()).toMatchObject({
        code: "ORG_NOT_INVOICEABLE",
      });
    },
  );

  it("writes no licence draft on an organisation closed while it waited", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    await billByHand("2027-01-01", "2027-01-13");
    // It names today, which closing never asks for, so only the status can stop it.
    let release!: () => void;
    const parked = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => (reached = resolve));
    const closing = prisma.$transaction(
      async (tx) => {
        await tx.billingSubscription.updateMany({
          where: { billingAccountId: org.billingAccountId },
          data: { updatedAt: new Date() },
        });
        reached();
        await parked;
        await tx.organization.update({
          where: { id: org.orgId },
          data: { status: "DEACTIVATED" },
        });
      },
      { timeout: 20_000 },
    );
    await holding;
    const waiting = raise({ from: "2027-01-13", to: "2027-01-14" });
    await waitForLockWaiters(1);
    release();
    await closing;
    expect((await waiting).status).toBe(409);
    expect(await invoices()).toHaveLength(1);
  });

  it("asks a suspended organisation for no day after a place's own end", async () => {
    await twoPeople();
    at("2027-02-01");
    await bill();
    at("2027-02-20");
    await suspend();
    // No job carries places on while it is suspended, so February had nobody.
    expect((await closeByUs()).status).toBe(200);
  });

  it("names each unbilled range, so an invoice can be raised for each", async () => {
    await licensedOrg({ model: "FLAT_FEE" });
    await billByHand("2027-01-05", "2027-01-08");
    const refused = await (await closeByUs()).json();
    expect(refused.error).toContain(
      "1 Jan 2027 to 4 Jan 2027 (₹400 before GST)",
    );
    expect(refused.error).toContain(
      "8 Jan 2027 to 12 Jan 2027 (₹500 before GST)",
    );
    await billByHand("2027-01-01", "2027-01-05");
    await billByHand("2027-01-08", "2027-01-13");
    expect((await closeByUs()).status).toBe(200);
  });

  it("is not held up by a per-person licence nobody has used", async () => {
    await licensedOrg({ model: "PER_SEAT" });
    await notStarted();
    await prisma.billingSubscription.update({
      where: { billingAccountId: org.billingAccountId },
      data: { activeSeatCount: 0 },
    });
    await prisma.programAssignment.updateMany({
      where: { programId },
      data: { status: "CANCELLED" },
    });
    expect((await closeByUs()).status).toBe(200);
  });
});

describe("closing after a licence ended while no GST invoice could be issued", () => {
  runAsUnregisteredPlatform();

  it("stays refused, with the ended places still priced", async () => {
    const { first, second } = await twoPeople();
    await cancel(first.placeId);
    await cancel(second.placeId);
    expect((await endContract()).status).toBe(200);
    const refused = await close();
    expect((await refused.json()).counts).toEqual({ licenceDays: 1 });
    expect((await closeByUs()).status).toBe(409);
  });
});
