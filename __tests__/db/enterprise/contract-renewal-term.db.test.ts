/**
 * A renewal runs as long as the term it renews: a term of whole India calendar
 * months by the same number of months, any other by the same length in days.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runAutoRenewContracts } from "../../../jobs/contracts/auto-renew-contracts";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { istDayStartOfKey } from "../../../lib/compliance/ist-period";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  jsonRequest,
  seedSponsorOrg,
  type SponsorOrg,
} from "./harness-sponsor";

const access: { member: { id: string; role: "OWNER" }; org: object } =
  vi.hoisted(() => ({ member: { id: "", role: "OWNER" }, org: {} }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async () => ({
    error: null,
    session: { user: { id: "owner", timezone: "Asia/Kolkata" } },
    ...access,
  })),
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/novu/stage-then-attempt")
  >("../../../lib/novu/stage-then-attempt")),
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

const day = (key: string) => istDayStartOfKey(key)!;
const at = (key: string) =>
  vi.setSystemTime(new Date(day(key).getTime() + 10 * 60 * 60 * 1000));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

async function term(from: string, to: string) {
  const org = await seedSponsorOrg();
  access.member = { id: org.owner.membershipId, role: "OWNER" };
  access.org = await prisma.organization.findUniqueOrThrow({
    where: { id: org.orgId },
  });
  const contract = await prisma.contract.create({
    data: {
      organizationId: org.orgId,
      billingAccountId: org.billingAccountId,
      status: "ACTIVE",
      autoRenew: true,
      effectiveFrom: day(from),
      effectiveTo: day(to),
    },
    select: { id: true },
  });
  return { org, contractId: contract.id };
}

const inForce = (org: SponsorOrg) =>
  prisma.contract.findFirstOrThrow({
    where: { organizationId: org.orgId, status: "ACTIVE" },
    select: { id: true, effectiveFrom: true, effectiveTo: true },
  });

/** The auto-renew job's successive terms, each run the day after one ends. */
async function renewals(org: SponsorOrg, ends: string[]) {
  const got: (Date | null)[] = [];
  for (const end of ends) {
    at(end);
    await runAutoRenewContracts({});
    got.push((await inForce(org)).effectiveTo);
  }
  return got;
}

it("keeps a one-year term a year long across a leap year", async () => {
  const { org } = await term("2027-01-01", "2028-01-01");
  expect(await renewals(org, ["2028-01-02", "2029-01-02"])).toEqual([
    day("2029-01-01"),
    day("2030-01-01"),
  ]);
});

it("keeps a monthly term on its day, through short months", async () => {
  const first = await term("2027-01-01", "2027-02-01");
  expect(await renewals(first.org, ["2027-02-02", "2027-03-02"])).toEqual([
    day("2027-03-01"),
    day("2027-04-01"),
  ]);
  const last = await term("2027-01-31", "2027-02-28");
  expect(
    await renewals(last.org, ["2027-03-01", "2027-04-01", "2027-05-01"]),
  ).toEqual([day("2027-03-31"), day("2027-04-30"), day("2027-05-31")]);
});

it("renews a term that isn't whole months by its length in days", async () => {
  // 45 days.
  const { org } = await term("2027-01-01", "2027-02-15");
  expect(await renewals(org, ["2027-02-16"])).toEqual([day("2027-04-01")]);
});

it("offers the same months when an organisation renews by hand", async () => {
  const { org, contractId } = await term("2027-01-01", "2028-01-01");
  at("2027-06-01");
  const res = await supersede(jsonRequest("POST", { reason: "RENEWAL" }), {
    params: Promise.resolve({ orgId: org.orgId, contractId }),
  });
  expect(res.status).toBe(201);
  expect((await inForce(org)).effectiveTo).toEqual(day("2029-01-01"));
});

describe("with a licence", () => {
  runAsRegisteredPlatform();

  it("keeps a licence of 29 February and its contract on one day, through the next leap year", async () => {
    const { org, contractId } = await term("2028-02-29", "2029-02-28");
    await prisma.organizationTaxInfo.create({
      data: { organizationId: org.orgId, gstStateCode: "29" },
    });
    await prisma.billingSubscription.create({
      data: {
        billingAccountId: org.billingAccountId,
        contractId,
        model: "FLAT_FEE",
        cycle: "ANNUAL",
        flatFeePaise: 1_200_000,
        startsAt: day("2028-02-29"),
        endsAt: day("2029-02-28"),
        currentCycleStart: day("2028-02-29"),
        currentCycleEnd: day("2029-02-28"),
        nextInvoiceAt: day("2029-02-28"),
      },
    });
    expect(
      await renewals(org, [
        "2029-03-01",
        "2030-03-01",
        "2031-03-01",
        "2032-03-01",
      ]),
    ).toEqual([
      day("2030-02-28"),
      day("2031-02-28"),
      day("2032-02-29"),
      day("2033-02-28"),
    ]);
    // Each year is billed whole, the one of 366 days too.
    const invoices = await prisma.organizationInvoice.findMany({
      where: { organizationId: org.orgId },
    });
    expect(invoices.map((i) => i.subtotalPaise)).toEqual(
      Array(4).fill(1_200_000),
    );
    const { currentCycleEnd, endsAt } =
      await prisma.billingSubscription.findFirstOrThrow({
        where: { billingAccountId: org.billingAccountId },
      });
    expect(currentCycleEnd).toEqual(endsAt);
  });
});
