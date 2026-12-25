/** @vitest-environment node */
/** The lapse locks the case row before it reads eligibility, so a run that read it first cannot record a second lapse. */

import { expect, it, vi } from "vitest";
const mockStatements: string[] = vi.hoisted(() => []);
const mockTx = vi.hoisted(() => ({
  $queryRaw: vi.fn(async (sql: TemplateStringsArray) => {
    const text = sql.join("?");
    mockStatements.push(text.includes("FOR UPDATE") ? "lock" : "eligibility");
    return text.includes("FOR UPDATE") ? [{ id: "case-1" }] : [];
  }),
  supportCase: {
    findUniqueOrThrow: vi.fn(async function () {
      return { updatedAt: new Date(0) };
    }),
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    $queryRaw: vi.fn(async () => [{ id: "case-1" }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(mockTx)),
  },
  ALLOCATION_TX_MAX_WAIT_MS: 1000,
  ALLOCATION_TX_TIMEOUT_MS: 1000,
}));

import { sweepConductRemovalDeadlines } from "@/lib/support/conduct-removal-case";

it("takes the row lock before it tests eligibility", async () => {
  await sweepConductRemovalDeadlines({ limit: 5, now: new Date(), errors: [] });
  expect(mockStatements[0]).toBe("lock");
});
