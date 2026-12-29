/**
 * Billing periods and program places are counted on the India calendar, through
 * the rows the two jobs read.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { runAdvanceProgramCycles } from "../../../jobs/billing/advance-program-cycles";
import { runGenerateSubscriptionInvoices } from "../../../jobs/billing/generate-subscription-invoices";
import { istDayStartOfKey } from "../../../lib/compliance/ist-period";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  addMember,
  seedSeat,
  seedSeatProgram,
  seedSponsorOrg,
} from "./harness-sponsor";

runAsRegisteredPlatform();

const day = (key: string) => istDayStartOfKey(key)!;
const at = (key: string) =>
  vi.setSystemTime(new Date(day(key).getTime() + 10 * 60 * 60 * 1000));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());

it("rolls a place from the end of February back to the 31st", async () => {
  const org = await seedSponsorOrg();
  const { contractId, programId } = await seedSeatProgram(org, { seats: 1 });
  await prisma.contract.update({
    where: { id: contractId },
    data: {
      effectiveFrom: day("2027-01-01"),
      effectiveTo: day("2028-01-01"),
      autoRenew: true,
    },
  });
  const learner = await addMember(org.orgId, "MEMBER");
  await seedSeat(programId, learner.membershipId, {
    periodStart: day("2027-01-31"),
    periodEnd: day("2027-02-28"),
  });

  at("2027-03-01");
  await runAdvanceProgramCycles({});

  expect(
    await prisma.programAssignment.findFirstOrThrow({
      where: { programId, status: "ACTIVE" },
      select: { periodStart: true, periodEnd: true },
    }),
  ).toEqual({
    periodStart: day("2027-02-28"),
    periodEnd: day("2027-03-31"),
  });
});

it("rolls a place on the dates it has when claimed, not those first read", async () => {
  const org = await seedSponsorOrg();
  const { contractId, programId } = await seedSeatProgram(org, { seats: 1 });
  await prisma.contract.update({
    where: { id: contractId },
    data: {
      effectiveFrom: day("2027-01-01"),
      effectiveTo: day("2027-03-30"),
      autoRenew: true,
    },
  });
  const learner = await addMember(org.orgId, "MEMBER");
  const seatId = await seedSeat(programId, learner.membershipId, {
    periodStart: day("2027-01-31"),
    periodEnd: day("2027-02-28"),
  });
  at("2027-03-01");

  // The start is edited after the job has read its work.
  const transaction = prisma.$transaction.bind(prisma);
  const spy = vi.spyOn(prisma, "$transaction").mockImplementation((async (
    ...args: Parameters<typeof transaction>
  ) => {
    await prisma.programAssignment.updateMany({
      where: { id: seatId, status: "ACTIVE" },
      data: { periodStart: day("2027-02-01") },
    });
    return transaction(...args);
  }) as typeof prisma.$transaction);
  try {
    await runAdvanceProgramCycles({});
  } finally {
    spy.mockRestore();
  }

  // From the 1st, the next period ends on 28 March, inside the term.
  expect(
    await prisma.programAssignment.findFirstOrThrow({
      where: { programId, status: "ACTIVE" },
      select: { periodEnd: true },
    }),
  ).toEqual({ periodEnd: day("2027-03-28") });
});

it("moves a licence started on the 31st to the end of each month", async () => {
  const org = await seedSponsorOrg();
  const { contractId, subscriptionId } = await seedSeatProgram(org);
  await prisma.contract.update({
    where: { id: contractId },
    data: { effectiveFrom: day("2027-01-31") },
  });
  await prisma.billingSubscription.update({
    where: { id: subscriptionId },
    data: {
      model: "FLAT_FEE",
      cycle: "MONTHLY",
      flatFeePaise: 100_000,
      ratePerSeatPaise: null,
      startsAt: day("2027-01-31"),
      currentCycleStart: day("2027-01-31"),
      currentCycleEnd: day("2027-02-28"),
      nextInvoiceAt: day("2027-02-28"),
    },
  });
  const clock = () =>
    prisma.billingSubscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      select: { currentCycleStart: true, currentCycleEnd: true },
    });

  at("2027-03-01");
  await runGenerateSubscriptionInvoices({});
  expect(await clock()).toEqual({
    currentCycleStart: day("2027-02-28"),
    currentCycleEnd: day("2027-03-31"),
  });
  at("2027-04-01");
  await runGenerateSubscriptionInvoices({});
  expect(await clock()).toEqual({
    currentCycleStart: day("2027-03-31"),
    currentCycleEnd: day("2027-04-30"),
  });
});
