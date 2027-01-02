/**
 * @vitest-environment node
 */

/**
 * The refund preview tells a staff reviewer what they may still refund before
 * their rolling limit, read by the function the approval refuses with; an
 * admin, whom no limit binds, gets none. It also carries what the
 * recommendation says the refund is for: its purpose or the sessions ticked.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockOpsRows = vi.hoisted(() => vi.fn());
let mockRole: "STAFF" | "ADMIN" = vi.hoisted(() => "STAFF");

const RECOMMENDATION = vi.hoisted(() => ({
  id: "0193a8b2-0000-7000-8000-000000000012",
  paymentId: "pay-1",
  amountPaise: 120_000,
  purpose: null as string | null,
  sessionsRemoved: null as number | null,
  coveredOccurrenceIds: [] as string[],
}));
let mockRecommendation = vi.hoisted(() => RECOMMENDATION);
const mockOccurrences = vi.hoisted(() => vi.fn());

const mockTx = vi.hoisted(() => ({
  supportCase: {
    findFirst: async () => ({ id: "0193a8b2-0000-7000-8000-000000000011" }),
  },
  supportFinancialRecommendation: {
    findFirst: async () => mockRecommendation,
  },
  appointmentOccurrence: {
    findMany: (...a: unknown[]) => mockOccurrences(...a),
  },
  opsActionLog: { findMany: (...a: unknown[]) => mockOpsRows(...a) },
}));

vi.mock("../../lib/redis", () => ({
  acquireLock: vi.fn(),
  releaseLock: vi.fn(),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: async () => ({
    session: { user: { id: "op-1", role: mockRole } },
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (run: (tx: unknown) => unknown) => run(mockTx),
  },
}));
vi.mock("../../lib/support/case-access", () => ({
  canCorrespondOnCase: async () => true,
}));
vi.mock("../../lib/support/case-actions", () => ({
  CaseActionError: class CaseActionError extends Error {},
  quoteCaseRefund: async () => ({
    refundablePaise: 300_000,
    committedPaise: 0,
    memberCharges: [],
    rail: "GATEWAY",
    blocked: null,
    note: null,
  }),
}));

import { GET } from "../../app/api/support/cases/[caseId]/recommendations/[recommendationId]/preview/route";
import { assertBoundedRefund } from "../../lib/support/money-policy";

const preview = async () => {
  const res = await GET(new NextRequest("http://test/preview"), {
    params: Promise.resolve({
      caseId: "0193a8b2-0000-7000-8000-000000000011",
      recommendationId: "0193a8b2-0000-7000-8000-000000000012",
    }),
  });
  return (await res.json()).data;
};

beforeEach(() => {
  vi.clearAllMocks();
  mockRole = "STAFF";
  mockRecommendation = RECOMMENDATION;
  mockOpsRows.mockResolvedValue([
    { after: { movedPaise: 2_000_000 } },
    { after: { movedPaise: 680_000 } },
    { after: { status: "FAILED" } },
  ]);
});

it("gives a staff reviewer the limit less what their own rows moved in the last 24 hours", async () => {
  const data = await preview();
  expect(data.roomLeftPaise).toBe(320_000);
  const read = mockOpsRows.mock.calls[0][0];
  expect(read.where.actorUserId).toBe("op-1");
  expect(read.where.action).toEqual({
    in: [
      "support.refund.review",
      "support.charge.waive",
      "appointment.cancel.platform",
      "appointment.seat.remove",
      "session.set-outcome",
      "session.confirm-outcome",
      "class.cancel-session",
    ],
  });
});

it("shows the figure the approval refuses above", async () => {
  const { roomLeftPaise } = await preview();
  const staff = { userId: "op-1", role: "STAFF" as const };
  const db = mockTx as unknown as Parameters<typeof assertBoundedRefund>[0];
  const charge = (newPaise: number) => [
    { paymentId: "pay-1", newPaise, priorPaise: 0 },
  ];
  await expect(
    assertBoundedRefund(db, staff, charge(roomLeftPaise)),
  ).resolves.toBeUndefined();
  await expect(
    assertBoundedRefund(db, staff, charge(roomLeftPaise + 1)),
  ).rejects.toMatchObject({ code: "STAFF_DAILY_LIMIT" });
});

it("gives an admin reviewer no figure, and reads no rows for one", async () => {
  mockRole = "ADMIN";
  const data = await preview();
  expect(data.roomLeftPaise).toBeNull();
  expect(mockOpsRows).not.toHaveBeenCalled();
  expect(data).toMatchObject({
    refundablePaise: 300_000,
    amountPaise: 120_000,
  });
});

it("carries the purpose, or the lost sessions ticked with their times", async () => {
  mockRecommendation = { ...RECOMMENDATION, purpose: "GOODWILL" };
  expect(await preview()).toMatchObject({
    purpose: "GOODWILL",
    sessionsRemoved: null,
    coveredSessions: [],
  });
  expect(mockOccurrences).not.toHaveBeenCalled();

  mockRecommendation = {
    ...RECOMMENDATION,
    sessionsRemoved: 2,
    coveredOccurrenceIds: ["occ-1"],
  };
  mockOccurrences.mockResolvedValue([
    { id: "occ-1", startsAt: new Date("2026-12-01T10:00:00.000Z") },
  ]);
  expect(await preview()).toMatchObject({
    purpose: null,
    sessionsRemoved: 2,
    coveredSessions: [{ id: "occ-1", startsAt: "2026-12-01T10:00:00.000Z" }],
  });
  expect(mockOccurrences.mock.calls[0][0].where).toEqual({
    id: { in: ["occ-1"] },
  });
});
