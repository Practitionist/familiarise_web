/**
 * @jest-environment node
 */

/**
 * `frozenWalletAccountIds`: an account is frozen while the latest event under
 * its freeze key is a freeze, the same rule `isWalletFrozen` applies to one.
 */

const mockEvents = { findMany: jest.fn() };
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    get systemEvent() {
      return mockEvents;
    },
  },
}));
jest.mock("../../lib/observability/run-failures", () => ({
  createRunFailureReporter: jest.fn(),
}));

import { frozenWalletAccountIds } from "../../lib/payments/wallet-freeze";
import prisma from "../../lib/prisma";

const event = (billingAccountId: string, category: string) => ({
  correlationId: `wallet-freeze:${billingAccountId}`,
  category,
});

beforeEach(() => {
  jest.clearAllMocks();
});

it("reads the freeze and unfreeze events of every account, newest first, in one statement", async () => {
  mockEvents.findMany.mockResolvedValue([]);
  await expect(frozenWalletAccountIds(prisma)).resolves.toEqual([]);
  expect(mockEvents.findMany).toHaveBeenCalledTimes(1);
  expect(mockEvents.findMany).toHaveBeenCalledWith({
    where: {
      correlationId: { startsWith: "wallet-freeze:" },
      category: { in: ["WALLET_FREEZE", "WALLET_UNFREEZE"] },
    },
    orderBy: { createdAt: "desc" },
    select: { correlationId: true, category: true },
  });
});

it("lists an account whose latest event is a freeze, and not one since unfrozen", async () => {
  // Newest first, as the read orders them.
  mockEvents.findMany.mockResolvedValue([
    event("ba-refrozen", "WALLET_FREEZE"),
    event("ba-released", "WALLET_UNFREEZE"),
    event("ba-frozen", "WALLET_FREEZE"),
    event("ba-refrozen", "WALLET_UNFREEZE"),
    event("ba-released", "WALLET_FREEZE"),
    event("ba-refrozen", "WALLET_FREEZE"),
  ]);
  await expect(frozenWalletAccountIds(prisma)).resolves.toEqual([
    "ba-refrozen",
    "ba-frozen",
  ]);
});

it("skips an event with no freeze key", async () => {
  mockEvents.findMany.mockResolvedValue([
    { correlationId: null, category: "WALLET_FREEZE" },
    event("ba-1", "WALLET_FREEZE"),
  ]);
  await expect(frozenWalletAccountIds(prisma)).resolves.toEqual(["ba-1"]);
});
