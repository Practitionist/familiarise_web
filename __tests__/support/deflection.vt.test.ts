/**
 * @vitest-environment node
 */

/**
 * #705 — the number that says whether the tree works.
 *
 * "What fraction of conversations resolve without a person" was unanswerable
 * here, and not merely unmeasured: the platform scope returned before any write
 * at all, so a user the tree helped left no trace to count after the fact.
 *
 * The read side deliberately reports null rather than 0% on an empty window.
 * No traffic and no deflection are different facts, and a dashboard that
 * renders them identically invites the wrong decision.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportFlowOutcome: {
      create: vi.fn(),
      groupBy: vi.fn(),
      findMany: vi.fn(),
    },
    supportCase: { findMany: vi.fn() },
  },
}));

import prisma from "@/lib/prisma";
import { METRICS_COHORT_CAP } from "@/lib/backoffice/support-metrics-schema";
import { deflectionSince, recordFlowOutcome } from "@/lib/support/deflection";

const mockPrisma = prisma as unknown as {
  supportFlowOutcome: {
    create: Mock;
    groupBy: Mock;
    findMany: Mock;
  };
  supportCase: { findMany: Mock };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.supportFlowOutcome.create.mockResolvedValue({ id: "out-1" });
  mockPrisma.supportFlowOutcome.findMany.mockResolvedValue([]);
  mockPrisma.supportCase.findMany.mockResolvedValue([]);
});

describe("recording an outcome", () => {
  it("stores the dimensions and no message body", async () => {
    const id = await recordFlowOutcome({
      scope: "PLATFORM",
      flowKey: "PAYMENTS_BILLING",
      terminalNodeId: "tracking",
      reason: "refund_status",
      outcome: "RESOLVED",
      userId: "u1",
    });
    expect(id).toBe("out-1");
    const { data } = mockPrisma.supportFlowOutcome.create.mock.calls[0][0];
    expect(data).toEqual({
      scope: "PLATFORM",
      flowKey: "PAYMENTS_BILLING",
      terminalNodeId: "tracking",
      reason: "refund_status",
      outcome: "RESOLVED",
      userId: "u1",
      organizationId: null,
    });
    expect(Object.keys(data)).not.toContain("body");
    expect(Object.keys(data)).not.toContain("message");
  });

  it("never lets a failed counter take down the support turn", async () => {
    mockPrisma.supportFlowOutcome.create.mockRejectedValue(
      new Error("db down"),
    );
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      recordFlowOutcome({
        scope: "APPOINTMENT",
        flowKey: "CANCEL_REFUND",
        outcome: "ESCALATED",
        userId: "u1",
      }),
    ).resolves.toBeNull();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("shares the caller's transaction when given one, so it can be rolled back", async () => {
    const tx = {
      supportFlowOutcome: {
        create: vi.fn().mockResolvedValue({ id: "out-tx" }),
      },
    };
    await recordFlowOutcome(
      {
        scope: "APPOINTMENT",
        flowKey: "RESCHEDULE",
        outcome: "RESOLVED",
        userId: "u1",
      },
      tx as never,
    );
    expect(tx.supportFlowOutcome.create).toHaveBeenCalled();
    expect(mockPrisma.supportFlowOutcome.create).not.toHaveBeenCalled();
  });
});

describe("reading the rate", () => {
  it("computes deflection to one decimal", async () => {
    mockPrisma.supportFlowOutcome.groupBy.mockResolvedValue([
      { outcome: "RESOLVED", _count: { _all: 7 } },
      { outcome: "ESCALATED", _count: { _all: 3 } },
    ]);
    const s = await deflectionSince(new Date(0));
    expect(s).toEqual({
      resolved: 7,
      escalated: 3,
      total: 10,
      deflectionRate: 70,
      resolvedUsers: 0,
      recontactedUsers: 0,
      recontactRate7d: null,
      capped: false,
    });
  });

  it("reads the rows one at a time, oldest first, each with a row cap", async () => {
    const at = (hour: number) => new Date(Date.UTC(2026, 3, 10, hour));
    const reads = { inFlight: 0, peak: 0 };
    const slow = <T>(rows: T[]) =>
      async function read(): Promise<T[]> {
        reads.inFlight += 1;
        reads.peak = Math.max(reads.peak, reads.inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        reads.inFlight -= 1;
        return rows;
      };
    mockPrisma.supportFlowOutcome.groupBy.mockResolvedValue([
      { outcome: "RESOLVED", _count: { _all: 2 } },
    ]);
    mockPrisma.supportFlowOutcome.findMany
      .mockImplementationOnce(
        slow([
          { id: "o1", userId: "u1", createdAt: at(1) },
          { id: "o2", userId: "u2", createdAt: at(2) },
        ]),
      )
      .mockImplementationOnce(
        slow([{ id: "o3", userId: "u1", createdAt: at(5) }]),
      );
    mockPrisma.supportCase.findMany.mockImplementation(slow([]));

    const s = await deflectionSince(new Date(0));
    expect(s).toMatchObject({
      resolvedUsers: 2,
      recontactedUsers: 1,
      capped: false,
    });
    expect(reads.peak).toBe(1);
    const bounded = {
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: METRICS_COHORT_CAP + 1,
    };
    for (const [args] of [
      ...mockPrisma.supportFlowOutcome.findMany.mock.calls,
      ...mockPrisma.supportCase.findMany.mock.calls,
    ]) {
      expect(args).toMatchObject(bounded);
    }
    expect(mockPrisma.supportFlowOutcome.findMany).toHaveBeenCalledTimes(2);
    expect(mockPrisma.supportCase.findMany).toHaveBeenCalledTimes(1);
  });

  it("says so when more help flows were settled than one read takes, and counts the earliest", async () => {
    mockPrisma.supportFlowOutcome.groupBy.mockResolvedValue([
      { outcome: "RESOLVED", _count: { _all: METRICS_COHORT_CAP + 1 } },
    ]);
    const rows = Array.from({ length: METRICS_COHORT_CAP + 1 }, (_, i) => ({
      id: `o${i}`,
      userId: `u${i}`,
      createdAt: new Date(i * 1000),
    }));
    mockPrisma.supportFlowOutcome.findMany
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    const s = await deflectionSince(new Date(0));
    expect(s.capped).toBe(true);
    expect(s.resolvedUsers).toBe(METRICS_COHORT_CAP);
  });

  it("reports null, not zero, on an empty window", async () => {
    mockPrisma.supportFlowOutcome.groupBy.mockResolvedValue([]);
    const s = await deflectionSince(new Date(0));
    expect(s.total).toBe(0);
    expect(s.deflectionRate).toBeNull();
  });

  it("reports 0 when every conversation escalated", async () => {
    mockPrisma.supportFlowOutcome.groupBy.mockResolvedValue([
      { outcome: "ESCALATED", _count: { _all: 4 } },
    ]);
    const s = await deflectionSince(new Date(0));
    expect(s.deflectionRate).toBe(0);
  });
});
