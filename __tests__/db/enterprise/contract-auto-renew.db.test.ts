/**
 * A contract renewing itself at term end on real Postgres, which allows one ACTIVE
 * contract per billing account: the programme, its seat and the licence move to the
 * successor, and the jobs run in their scheduled order so the seat rolls.
 */
import { expect, it } from "vitest";

import { runAdvanceProgramCycles } from "../../../jobs/billing/advance-program-cycles";
import { runAutoRenewContracts } from "../../../jobs/contracts/auto-renew-contracts";
import { dueTargets, type Target } from "../../../lib/cron/schedule";
import prisma from "../../../lib/prisma";
import {
  addMember,
  billedSeats,
  daysFromNow,
  seedSeat,
  seedSeatProgram,
  seedSponsorOrg,
} from "./harness-sponsor";

const JOBS: Partial<Record<Target, () => Promise<unknown>>> = {
  "auto-renew-contracts": () => runAutoRenewContracts({}),
  "advance-program-cycles": () => runAdvanceProgramCycles({}),
};

/** Both jobs' first slots of a day, in the order the ticker reaches them. */
function inScheduleOrder() {
  const order: Array<() => Promise<unknown>> = [];
  const seen = new Set<Target>();
  for (let minute = 0; minute < 24 * 60; minute += 5) {
    for (const name of dueTargets(new Date(Date.UTC(2027, 3, 1, 0, minute)))) {
      const run = JOBS[name];
      if (run && !seen.has(name)) {
        seen.add(name);
        order.push(run);
      }
    }
  }
  return order;
}

it("renews the contract and rolls the seat ending with the term", async () => {
  const org = await seedSponsorOrg();
  const { contractId, programId, subscriptionId } = await seedSeatProgram(org, {
    seats: 1,
  });
  const termStart = daysFromNow(-92);
  const termEnd = daysFromNow(-0.01);
  await prisma.contract.update({
    where: { id: contractId },
    data: { effectiveFrom: termStart, effectiveTo: termEnd, autoRenew: true },
  });
  const learner = await addMember(org.orgId, "MEMBER");
  const seatId = await seedSeat(programId, learner.membershipId, {
    periodStart: termStart,
    periodEnd: termEnd,
  });

  for (const run of inScheduleOrder()) await run();

  const old = await prisma.contract.findUniqueOrThrow({
    where: { id: contractId },
  });
  expect(old.status).toBe("EXPIRED");
  expect(old.supersessionReason).toBe("RENEWAL");
  const successor = await prisma.contract.findUniqueOrThrow({
    where: { id: old.supersededByContractId ?? "" },
  });
  expect(successor.status).toBe("ACTIVE");
  expect(successor.effectiveFrom).toEqual(termEnd);
  expect(
    await prisma.program.findUniqueOrThrow({
      where: { id: programId },
      select: { contractId: true },
    }),
  ).toEqual({ contractId: successor.id });
  expect(
    await prisma.billingSubscription.findUniqueOrThrow({
      where: { id: subscriptionId },
      select: { contractId: true },
    }),
  ).toEqual({ contractId: successor.id });
  expect(
    await prisma.programAssignment.findUniqueOrThrow({
      where: { id: seatId },
      select: { status: true },
    }),
  ).toEqual({ status: "ROLLED" });
  expect(
    await prisma.programAssignment.count({
      where: {
        programId,
        orgMembershipId: learner.membershipId,
        status: "ACTIVE",
        periodStart: termEnd,
      },
    }),
  ).toBe(1);
  expect(await billedSeats(subscriptionId)).toBe(1);
});
