/**
 * Renewing a contract before it ends keeps bookings open: the new contract
 * starts today and ends a term after the old end, the licence period already
 * running is billed once, and the next renewal is one term long again.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { runGenerateSubscriptionInvoices } from "../../../jobs/billing/generate-subscription-invoices";
import { runAutoRenewContracts } from "../../../jobs/contracts/auto-renew-contracts";
import prisma from "../../../lib/prisma";
import {
  istDateKey,
  istDayStartOfKey,
} from "../../../lib/compliance/ist-period";
import { findCoveringAssignment } from "../../../lib/payments/checkout/org-funding";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  addMember,
  DAY_MS,
  daysFromNow,
  seedSeat,
  seedSeatProgram,
  seedSponsorOrg,
} from "./harness-sponsor";

const access: { member: { id: string }; org: object } = vi.hoisted(() => ({
  member: { id: "" },
  org: {},
}));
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

runAsRegisteredPlatform();

// Never a whole number of months, so it renews by its length in days.
const TERM = 75 * DAY_MS;

async function seedRunningTerm() {
  const org = await seedSponsorOrg();
  access.member = { id: org.owner.membershipId };
  access.org = await prisma.organization.findUniqueOrThrow({
    where: { id: org.orgId },
  });
  const seeded = await seedSeatProgram(org, { seats: 1 });
  const from = daysFromNow(-30);
  const to = new Date(from.getTime() + TERM);
  await prisma.contract.update({
    where: { id: seeded.contractId },
    data: { effectiveFrom: from, effectiveTo: to, autoRenew: true },
  });
  const learner = await addMember(org.orgId, "MEMBER");
  await seedSeat(seeded.programId, learner.membershipId);
  return { org, learner, from, to, ...seeded };
}

const renew = (orgId: string, contractId: string, effectiveFrom: Date) =>
  supersede(
    new NextRequest("https://x.test/supersede", {
      method: "POST",
      body: JSON.stringify({ reason: "RENEWAL", effectiveFrom }),
    }),
    { params: Promise.resolve({ orgId, contractId }) },
  );

const activeContract = (orgId: string) =>
  prisma.contract.findFirstOrThrow({
    where: { organizationId: orgId, status: "ACTIVE" },
  });

it("lets a member book today and bills the running period once", async () => {
  const term = await seedRunningTerm();
  const { orgId } = term.org;
  const before = await prisma.billingSubscription.findUniqueOrThrow({
    where: { id: term.subscriptionId },
  });

  const today = istDayStartOfKey(istDateKey())!;
  expect((await renew(orgId, term.contractId, today)).status).toBe(201);

  const successor = await activeContract(orgId);
  expect(successor.effectiveFrom).toEqual(today);
  expect(successor.effectiveTo).toEqual(new Date(term.to.getTime() + TERM));
  expect(
    await findCoveringAssignment(
      term.learner.membershipId,
      orgId,
      "CONSULTATION",
    ),
  ).not.toBeNull();

  const afterPeriod = new Date(before.currentCycleEnd.getTime() + 60_000);
  await runGenerateSubscriptionInvoices({ windowStart: afterPeriod });
  await runGenerateSubscriptionInvoices({ windowStart: afterPeriod });

  const invoices = await prisma.organizationInvoice.findMany({
    where: { organizationId: orgId },
  });
  expect(invoices).toMatchObject([
    {
      contractId: successor.id,
      billingCycleStart: before.currentCycleStart,
      billingCycleEnd: before.currentCycleEnd,
    },
  ]);

  // The renewal after this one is one term again, not the longer first span.
  const newEnd = successor.effectiveTo!;
  await runAutoRenewContracts({
    windowStart: new Date(newEnd.getTime() + 60_000),
  });
  const next = await activeContract(orgId);
  expect(next.effectiveFrom).toEqual(newEnd);
  expect(next.effectiveTo).toEqual(new Date(newEnd.getTime() + TERM));
});

it("refuses a start that would leave a gap, changing nothing", async () => {
  const term = await seedRunningTerm();

  const res = await renew(term.org.orgId, term.contractId, term.to);

  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "FUTURE_START" });
  expect((await activeContract(term.org.orgId)).id).toBe(term.contractId);
});
