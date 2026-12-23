/**
 * Two "make this my default" requests for one expert at once, on real Postgres:
 * the switches run one after the other, both answer 200, and one account is the
 * default. A barrier in the stamp read holds the first switch until the second
 * has started, or for a second when the expert-row lock keeps it out.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";

const mockSession = vi.hoisted(() => ({ user: { id: "" } }));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => mockSession,
}));
vi.mock("../../lib/auth/step-up", () => ({
  requireFreshSession: () => null,
}));

let arrived = vi.hoisted(() => 0);
let releaseBoth: () => void = vi.hoisted(() => () => undefined);
const bothArrived = vi.hoisted(
  () =>
    new Promise<void>((resolve) => {
      releaseBoth = resolve;
    }),
);
vi.mock("../../lib/payments/payouts/payout-account-change", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/payments/payouts/payout-account-change")
  >("../../lib/payments/payouts/payout-account-change");
  return {
    ...actual,
    consultantDefaultSwitchStamp: async (
      ...args: Parameters<typeof actual.consultantDefaultSwitchStamp>
    ) => {
      arrived += 1;
      if (arrived === 2) releaseBoth();
      await Promise.race([
        bothArrived,
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
      return actual.consultantDefaultSwitchStamp(...args);
    },
  };
});

import { NextRequest } from "next/server";
import { PATCH } from "../../app/api/consultant/payout-accounts/[id]/route";

const makeDefault = (id: string) =>
  PATCH(
    new NextRequest(`http://localhost/api/consultant/payout-accounts/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ isDefault: true }),
    }),
    { params: Promise.resolve({ id }) },
  );

it("two concurrent default switches both succeed and leave one default", async () => {
  const { userId, expertProfileId } = await seedHost();
  mockSession.user.id = userId;
  const account = (isDefault: boolean) =>
    prisma.payoutAccount.create({
      data: { expertProfileId, provider: "RAZORPAY", isDefault },
      select: { id: true },
    });
  await account(true);
  const [first, second] = [await account(false), await account(false)];

  const statuses = (
    await Promise.all([makeDefault(first.id), makeDefault(second.id)])
  ).map((res) => res.status);

  expect(statuses).toEqual([200, 200]);
  const defaults = await prisma.payoutAccount.findMany({
    where: { expertProfileId, isDefault: true },
    select: { id: true },
  });
  expect(defaults).toHaveLength(1);
  expect([first.id, second.id]).toContain(defaults[0].id);
});
