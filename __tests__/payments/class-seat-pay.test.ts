// @vitest-environment node
/** A class seat's earning is paid per session held: which sessions count, how it divides, and who bears a refund. */
import { describe, expect, it } from "vitest";

import { heldSessionsOf } from "@/lib/payments/payouts/class-seat-pay";
import { allocateClawbackByPayee } from "@/lib/payments/payouts/earnings-reversal";
import { amountsPerTranche } from "@/lib/payments/payouts/tranche-amounts";

const day = (n: number) => new Date(Date.UTC(2027, 0, n, 10));

const session = (
  ordinal: number,
  completionStatus = "COMPLETED",
  over: Partial<{ id: string; endsAt: Date; deletedAt: Date | null }> = {},
) => ({
  id: `occ-${ordinal}`,
  ordinal,
  endsAt: day(ordinal),
  completionStatus,
  isTentative: false,
  deletedAt: null,
  ...over,
});

describe("the sessions that pay", () => {
  it("counts only held sessions the seat was sold, a make-up under its own number", () => {
    const held = heldSessionsOf({
      sessionsSold: [3, 4, 5],
      occurrences: [
        session(1),
        session(2),
        session(3),
        session(4, "VOIDED"),
        session(4, "COMPLETED", { id: "make-up", endsAt: day(9) }),
        session(5, "SCHEDULED"),
      ],
      refundKeys: [],
    });
    expect(held).toEqual({ ends: [day(3), day(9)], allHeld: false });
  });

  it("a session waiting for a person pays nothing", () => {
    expect(
      heldSessionsOf({
        sessionsSold: [1],
        occurrences: [session(1, "UNVERIFIED")],
        refundKeys: [],
      }),
    ).toEqual({ ends: [], allHeld: false });
  });

  it("a session given back for a refund is not the seat's, though the class held it", () => {
    expect(
      heldSessionsOf({
        sessionsSold: [1, 2],
        occurrences: [session(1), session(2)],
        refundKeys: ["occ:occ-2:pay:pay-1"],
      }),
    ).toEqual({ ends: [day(1)], allHeld: true });
  });
});

it("divides every amount to the paisa, the rest on the first session", () => {
  const rows = amountsPerTranche(
    { capacity: 1, count: 7, total: 7, capacityOf: () => 1 },
    { gross: 100_003, fee: 20_001, share: 80_002 },
  );
  expect(rows).toHaveLength(7);
  for (const [key, whole] of [
    ["gross", 100_003],
    ["fee", 20_001],
    ["share", 80_002],
  ] as const) {
    expect(rows.reduce((sum, r) => sum + r[key], 0)).toBe(whole);
  }
  expect(new Set(rows.slice(1).map((r) => r.share)).size).toBe(1);
});

describe("a refund on a class two people are paid for", () => {
  const row = (payee: string, k: number, share: number) => ({
    id: `${payee}-${k}`,
    expertProfileId: payee,
    cycleOrdinal: k,
    expertSharePaise: share,
    refundedSharePaise: 0,
    status: "PENDING",
    holdUntilAt: null,
  });
  const rows = [0, 1, 2].flatMap((k) => [
    row("host", k, 900),
    row("co-host", k, 100),
  ]);

  it("each bears their own share, from their own last sessions", () => {
    // Half the sale back: ₹13.50 of the host's ₹27 and ₹1.50 of the co-host's ₹3.
    const half = (payeeRows: readonly { expertSharePaise: number }[]) =>
      payeeRows.reduce((sum, r) => sum + r.expertSharePaise, 0) / 2;
    expect(Object.fromEntries(allocateClawbackByPayee(rows, half))).toEqual({
      "host-2": 900,
      "host-1": 450,
      "co-host-2": 100,
      "co-host-1": 50,
    });
  });
});
