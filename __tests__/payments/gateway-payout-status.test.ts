/**
 * RazorpayX's payout status is stored only forward in RazorpayX's order. The table
 * below is that order written out: for each status reported, the stored statuses it
 * may replace. A row that holds none (null) always takes the first report.
 */
import { GatewayPayoutStatus as S } from "@prisma/client";

import {
  gatewayStatusPredecessors,
  parseGatewayPayoutStatus,
  recordGatewayPayoutStatus,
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
    "reads %p as no status",
    (raw) => {
      expect(parseGatewayPayoutStatus(raw)).toBeNull();
    },
  );
});

describe("recordGatewayPayoutStatus", () => {
  const db = (count: number) => {
    const $executeRaw = jest.fn(async () => count);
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
