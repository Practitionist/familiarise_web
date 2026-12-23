/**
 * RazorpayX's payout status is stored only forward in RazorpayX's order. The table
 * below is that order written out: for each status reported, the stored statuses it
 * may replace. A row that holds none (null) always takes the first report.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayPayoutStatus as S } from "@prisma/client";

const mockExecuteRaw = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: { $executeRaw: (...a: unknown[]) => mockExecuteRaw(...a) },
}));

import {
  gatewayStatusPredecessors,
  parseGatewayPayoutStatus,
  recordGatewayPayoutStatus,
  recordStatusRead,
} from "@/lib/payments/payouts/gateway-payout-status";
import type { PrismaLike } from "@/lib/prisma";

const BEFORE_TERMINAL = [
  S.PENDING,
  S.QUEUED,
  S.SCHEDULED,
  S.PROCESSING,
  S.PROCESSED,
];

const REPLACES: Record<S, S[]> = {
  PENDING: [],
  QUEUED: [S.PENDING],
  SCHEDULED: [S.PENDING],
  PROCESSING: [S.PENDING, S.QUEUED, S.SCHEDULED],
  PROCESSED: [S.PENDING, S.QUEUED, S.SCHEDULED, S.PROCESSING],
  REVERSED: [...BEFORE_TERMINAL, S.FAILED],
  REJECTED: BEFORE_TERMINAL,
  CANCELLED: BEFORE_TERMINAL,
  FAILED: BEFORE_TERMINAL,
};

describe("the forward order", () => {
  it.each(
    Object.values(S).flatMap((next) =>
      [null, ...Object.values(S)].map((stored) => [stored, next] as const),
    ),
  )("stored %s, reported %s", (stored, next) => {
    const moves =
      stored === null || gatewayStatusPredecessors(next).includes(stored);
    expect(moves).toBe(stored === null || REPLACES[next].includes(stored));
  });

  it("covers all nine statuses and nothing else", () => {
    expect(Object.values(S).sort()).toEqual(Object.keys(REPLACES).sort());
  });

  it("stores a reversal after a payout was processed, and never a processed after a reversal", () => {
    expect(gatewayStatusPredecessors(S.REVERSED)).toContain(S.PROCESSED);
    expect(gatewayStatusPredecessors(S.PROCESSED)).not.toContain(S.REVERSED);
  });

  it("lets a failed payout become reversed, never the other way", () => {
    expect(gatewayStatusPredecessors(S.REVERSED)).toContain(S.FAILED);
    expect(gatewayStatusPredecessors(S.FAILED)).not.toContain(S.REVERSED);
  });

  it("never replaces a status with itself", () => {
    for (const s of Object.values(S)) {
      expect(gatewayStatusPredecessors(s)).not.toContain(s);
    }
  });
});

describe("parseGatewayPayoutStatus", () => {
  it.each([
    ["pending", S.PENDING],
    ["queued", S.QUEUED],
    ["scheduled", S.SCHEDULED],
    ["processing", S.PROCESSING],
    ["processed", S.PROCESSED],
    ["reversed", S.REVERSED],
    ["rejected", S.REJECTED],
    ["cancelled", S.CANCELLED],
    ["failed", S.FAILED],
    ["QUEUED", S.QUEUED],
  ])("reads %s as %s", (raw, stored) => {
    expect(parseGatewayPayoutStatus(raw)).toBe(stored);
  });

  it.each([["initiated"], ["completed"], [""], [null], [undefined]])(
    "reads %j as no status",
    (raw) => {
      expect(parseGatewayPayoutStatus(raw)).toBeNull();
    },
  );
});

describe("recordGatewayPayoutStatus", () => {
  const db = (count: number) => {
    const $executeRaw = vi.fn(async () => count);
    return { db: { $executeRaw } as unknown as PrismaLike, $executeRaw };
  };

  it("writes nothing for a status RazorpayX does not document", async () => {
    const { db: client, $executeRaw } = db(1);
    expect(
      await recordGatewayPayoutStatus(
        client,
        { rail: "org", id: "p" },
        "initiated",
      ),
    ).toBe(false);
    expect($executeRaw).not.toHaveBeenCalled();
  });

  it("sends one statement with the status and the statuses it may replace", async () => {
    const { db: client, $executeRaw } = db(1);
    expect(
      await recordGatewayPayoutStatus(
        client,
        { rail: "expert", id: "p" },
        "processing",
      ),
    ).toBe(true);
    expect($executeRaw).toHaveBeenCalledTimes(1);
    const [, status, id, earlier] = $executeRaw.mock.calls[0] as unknown[];
    expect([status, id, earlier]).toEqual([
      S.PROCESSING,
      "p",
      [S.PENDING, S.QUEUED, S.SCHEDULED],
    ]);
  });

  it("reports false when the row already holds that status or a later one", async () => {
    const { db: client } = db(0);
    expect(
      await recordGatewayPayoutStatus(
        client,
        { rail: "expert", providerPayoutId: "pout_1" },
        "queued",
      ),
    ).toBe(false);
  });
});

describe("recordStatusRead", () => {
  beforeEach(() => {
    mockExecuteRaw.mockReset();
  });

  it("records the raw answer, so a documented status the classifier holds (scheduled) is still stored", async () => {
    mockExecuteRaw.mockResolvedValue(1);
    const onError = vi.fn();
    await recordStatusRead(
      { rail: "org", id: "op_1" },
      { kind: "status", status: "scheduled" },
      onError,
    );
    expect(
      mockExecuteRaw.mock.calls.map(([, status, id]) => [status, id]),
    ).toEqual([[S.SCHEDULED, "op_1"]]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("writes nothing for a read that is not RazorpayX's answer", async () => {
    for (const lookup of [
      null,
      { kind: "unknown_id" as const, detail: "404" },
      { kind: "gateway_error" as const, detail: "503" },
    ]) {
      await recordStatusRead({ rail: "expert", id: "p" }, lookup, vi.fn());
    }
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });

  it("hands a failed write to onError and never throws", async () => {
    const boom = new Error("connection reset");
    mockExecuteRaw.mockRejectedValue(boom);
    const onError = vi.fn();
    await expect(
      recordStatusRead(
        { rail: "expert", id: "p" },
        { kind: "status", status: "processed" },
        onError,
      ),
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith(boom);
  });
});
