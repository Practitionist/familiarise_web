/**
 * A contract superseded at 01:30 IST with the dialog's default start (today's
 * IST date, sent as 00:00 IST) keeps sponsored checkout covered at once: the
 * successor is already in force when the programmes move to it.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import prisma from "../../../lib/prisma";
import {
  istDateKey,
  istDayStartOfKey,
} from "../../../lib/compliance/ist-period";
import { findCoveringAssignment } from "../../../lib/payments/checkout/org-funding";
import { POST as supersede } from "../../../app/api/organizations/[orgId]/contracts/[contractId]/supersede/route";
import { seedWalletMember } from "../booking/harness-overage";
import { seedUser } from "../seed";

const mockAccess: { member: { id: string }; org: Record<string, unknown> } =
  vi.hoisted(() => ({
    member: { id: "" },
    org: {},
  }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      error: null,
      session: { user: { id: "owner", timezone: "Asia/Kolkata" } },
      ...mockAccess,
    };
  }),
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/novu/stage-then-attempt")
  >("../../../lib/novu/stage-then-attempt")),
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

// 01:30 IST on 8 December is 20:00 UTC on 7 December. Only Date is faked.
const AT_0130_IST = new Date("2026-12-07T20:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({
    now: AT_0130_IST,
    toNotFake: [
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });
});
afterEach(() => vi.useRealTimers());

it("covers sponsored checkout right after a 01:30 IST amendment", async () => {
  const learner = await seedUser("USER", "learner");
  const { orgId } = await seedWalletMember(learner.userId, 100_000);
  const owner = await seedUser("USER", "learner");
  const ownerMembership = await prisma.orgMembership.create({
    data: { userId: owner.userId, organizationId: orgId, role: "OWNER" },
  });
  const org = await prisma.organization.findUniqueOrThrow({
    where: { id: orgId },
  });
  mockAccess.member = { id: ownerMembership.id };
  mockAccess.org = { ...org, requiresPO: false };
  const old = await prisma.contract.findFirstOrThrow({
    where: { organizationId: orgId, status: "ACTIVE" },
  });
  const learnerMembership = await prisma.orgMembership.findFirstOrThrow({
    where: { organizationId: orgId, userId: learner.userId },
  });
  expect(
    await findCoveringAssignment(learnerMembership.id, orgId, "CONSULTATION"),
  ).not.toBeNull();

  // The dialog's default: today's IST date, sent as 00:00 IST.
  const res = await supersede(
    new NextRequest(
      `https://x.test/api/organizations/${orgId}/contracts/${old.id}/supersede`,
      {
        method: "POST",
        body: JSON.stringify({
          reason: "AMENDMENT",
          effectiveFrom: istDayStartOfKey(istDateKey())!.toISOString(),
          effectiveTo: null,
          autoRenew: true,
        }),
      },
    ),
    { params: Promise.resolve({ orgId, contractId: old.id }) },
  );
  expect(res.status).toBe(201);

  const successor = await prisma.contract.findFirstOrThrow({
    where: { organizationId: orgId, status: "ACTIVE" },
    select: { id: true, effectiveFrom: true },
  });
  expect(successor.id).not.toBe(old.id);
  expect(successor.effectiveFrom).toEqual(new Date("2026-12-07T18:30:00.000Z"));
  expect(
    await findCoveringAssignment(learnerMembership.id, orgId, "CONSULTATION"),
  ).not.toBeNull();
});
