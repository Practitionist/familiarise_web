/**
 * @vitest-environment node
 */

/**
 * `frozenWalletAccountIds`: an account is frozen while the latest event under
 * its freeze key is a freeze, the same rule `isWalletFrozen` applies to one.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockEvents = vi.hoisted(() => ({ findMany: vi.fn() }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    get systemEvent() {
      return mockEvents;
    },
  },
}));
vi.mock("../../lib/observability/run-failures", () => ({
  createRunFailureReporter: vi.fn(),
}));

import { frozenWalletAccountIds } from "../../lib/payments/wallet-freeze";
import prisma from "../../lib/prisma";

const event = (billingAccountId: string, category: string) => ({
  correlationId: `wallet-freeze:${billingAccountId}`,
  category,
});

beforeEach(() => {
  vi.clearAllMocks();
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
    // The id settles a freeze and an unfreeze written in one instant.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { correlationId: true, category: true },
  });
});

it("lists an account whose latest event is a freeze, and not one since unfrozen", async () => {
  // Newest first, as the read orders them.
  mockEvents.findMany.mockResolvedValue([
    event("0193a8b2-0000-7000-8000-000000000ba1", "WALLET_FREEZE"),
    event("0193a8b2-0000-7000-8000-000000000ba2", "WALLET_UNFREEZE"),
    event("0193a8b2-0000-7000-8000-000000000ba3", "WALLET_FREEZE"),
    event("0193a8b2-0000-7000-8000-000000000ba1", "WALLET_UNFREEZE"),
    event("0193a8b2-0000-7000-8000-000000000ba2", "WALLET_FREEZE"),
    event("0193a8b2-0000-7000-8000-000000000ba1", "WALLET_FREEZE"),
  ]);
  await expect(frozenWalletAccountIds(prisma)).resolves.toEqual([
    "0193a8b2-0000-7000-8000-000000000ba1",
    "0193a8b2-0000-7000-8000-000000000ba3",
  ]);
});

it("skips an event with no freeze key", async () => {
  mockEvents.findMany.mockResolvedValue([
    { correlationId: null, category: "WALLET_FREEZE" },
    event("0193a8b2-0000-7000-8000-000000000ba4", "WALLET_FREEZE"),
  ]);
  await expect(frozenWalletAccountIds(prisma)).resolves.toEqual([
    "0193a8b2-0000-7000-8000-000000000ba4",
  ]);
});
