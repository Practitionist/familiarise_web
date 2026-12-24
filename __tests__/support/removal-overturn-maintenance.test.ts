/**
 * @vitest-environment node
 */

// Overturning a conduct removal drives its owed refund after commit, so it waits
// out DEGRADED, OFFLINE and an unreadable phase; every other decision does not.

import { beforeEach, expect, it, vi } from "vitest";
const mockPhase = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<string | null>>(),
);
vi.mock("../../lib/maintenance-cron", () => ({
  readMaintenancePhase: (...args: unknown[]) => mockPhase(...args),
}));

vi.mock("next/cache", async () => ({
  ...(await vi.importActual<typeof import("next/cache")>("next/cache")),
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));

const mockSettle = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../lib/support/conduct-removal-case", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/support/conduct-removal-case")
  >("../../lib/support/conduct-removal-case")),
  settleDecidedRemoval: () => mockSettle(),
}));

const mockCase = vi.hoisted(() => ({
  id: "case-1",
  category: "CONDUCT_REMOVAL" as string | null,
  appealOfDecisionId: null,
}));
const mockTransaction = vi.hoisted(() =>
  vi.fn(async function () {
    return { decisionId: "dec-1" };
  }),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCase: { findUnique: async () => mockCase },
    supportCaseDecision: { findFirst: async () => null },
    $transaction: () => mockTransaction(),
  },
}));

import {
  CaseActionError,
  performCaseAction,
  type CaseAction,
} from "../../lib/support/case-actions";

const ADMIN = { userId: "admin-1", role: "ADMIN" as const, freshSession: true };
const decide = (outcome: "OVERTURNED" | "UPHELD"): CaseAction => ({
  action: "DECIDE",
  outcome,
  explanation: "Reviewed the recording and the report.",
  clientActionId: "c0b8f3e2-6c1d-4f1a-9a55-2f6f3c1d7e10",
  expectedUpdatedAt: "2026-12-07T10:00:00.000Z",
});

beforeEach(() => {
  vi.clearAllMocks();
  mockCase.category = "CONDUCT_REMOVAL";
  mockPhase.mockResolvedValue("OFF");
});

it.each([
  ["DEGRADED", "DEGRADED", "MAINTENANCE"],
  ["OFFLINE", "OFFLINE", "MAINTENANCE"],
  ["unreadable", null, "MAINTENANCE_STATE_UNREADABLE"],
])(
  "refuses to overturn a conduct removal with 503 when the phase is %s",
  async (_, phase, code) => {
    mockPhase.mockResolvedValue(phase);

    const error = await performCaseAction(
      "case-1",
      ADMIN,
      decide("OVERTURNED"),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CaseActionError);
    expect(error).toMatchObject({ code, status: 503 });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockSettle).not.toHaveBeenCalled();
  },
);

it("overturns a conduct removal when the phase is OFF", async () => {
  await performCaseAction("case-1", ADMIN, decide("OVERTURNED"));

  expect(mockTransaction).toHaveBeenCalledTimes(1);
  expect(mockSettle).toHaveBeenCalledTimes(1);
});

it("records an ordinary decision in DEGRADED without reading the phase", async () => {
  mockPhase.mockResolvedValue("DEGRADED");

  await performCaseAction("case-1", ADMIN, decide("UPHELD"));

  expect(mockTransaction).toHaveBeenCalledTimes(1);
  expect(mockPhase).not.toHaveBeenCalled();
});

it("lets an overturn that refunds nothing (a moderation appeal) through in DEGRADED", async () => {
  mockPhase.mockResolvedValue("DEGRADED");
  mockCase.category = null;

  await performCaseAction("case-1", ADMIN, decide("OVERTURNED"));

  expect(mockTransaction).toHaveBeenCalledTimes(1);
});
