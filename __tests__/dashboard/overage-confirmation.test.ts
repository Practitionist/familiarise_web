/**
 * @jest-environment jsdom
 */

import {
  AUTO_RECHECK_DELAYS_MS,
  MARKER_TTL_MS,
  OVERDUE_AFTER_MS,
  autoRecheckDelays,
  chargeView,
  loadMarkers,
  markerVerdict,
  storeMarkers,
  upsertMarker,
  verifyOutcome,
  withoutMarker,
} from "@/lib/dashboard/overage-confirmation";

const KEY = "familiarise.overageSubmittedPayments";
const NOW = 1_800_000_000_000;
const marker = (chargeId: string, submittedAt = NOW) => ({
  chargeId,
  orderId: `order_${chargeId}`,
  submittedAt,
});

beforeEach(() => localStorage.clear());

describe("marker store", () => {
  it("round-trips, replaces per charge and removes the key when empty", () => {
    storeMarkers(upsertMarker([marker("a")], marker("b")));
    expect(loadMarkers(NOW)).toEqual([marker("a"), marker("b")]);

    const replaced = upsertMarker(loadMarkers(NOW), marker("a", NOW + 5));
    expect(replaced.filter((m) => m.chargeId === "a")).toEqual([
      marker("a", NOW + 5),
    ]);

    storeMarkers(withoutMarker(withoutMarker(replaced, "a"), "b"));
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("prunes markers older than seven days and writes the pruned list back", () => {
    storeMarkers([marker("old", NOW - MARKER_TTL_MS), marker("fresh")]);
    expect(loadMarkers(NOW)).toEqual([marker("fresh")]);
    expect(JSON.parse(localStorage.getItem(KEY) ?? "[]")).toEqual([
      marker("fresh"),
    ]);
  });

  it("drops a corrupt entry but keeps the valid ones; unparseable JSON reads as none", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([{ chargeId: "x" }, marker("ok"), "junk"]),
    );
    expect(loadMarkers(NOW)).toEqual([marker("ok")]);

    localStorage.setItem(KEY, "{not json");
    expect(loadMarkers(NOW)).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("survives a storage that throws", () => {
    const get = jest
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("SecurityError");
      });
    const set = jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    expect(loadMarkers(NOW)).toEqual([]);
    expect(() => storeMarkers([marker("a")])).not.toThrow();
    get.mockRestore();
    set.mockRestore();
  });
});

describe("markerVerdict", () => {
  const m = marker("a");
  it("trusts only a read started after the checkout", () => {
    expect(markerVerdict(m, { startedAt: NOW - 1, charges: [] })).toBe(
      "pending",
    );
  });
  it("reads absent as confirmed, FAILED as failed and PENDING as pending", () => {
    const read = (status?: string) => ({
      startedAt: NOW + 1,
      charges: status ? [{ id: "a", status }] : [],
    });
    expect(markerVerdict(m, read())).toBe("confirmed");
    expect(markerVerdict(m, read("FAILED"))).toBe("failed");
    expect(markerVerdict(m, read("PENDING"))).toBe("pending");
  });
});

describe("chargeView", () => {
  it("shows Pay only without a marker, then confirming, slow and overdue", () => {
    const m = marker("a");
    expect(chargeView(undefined, NOW, false)).toBe("pay");
    expect(chargeView(m, NOW + 1000, false)).toBe("confirming");
    expect(chargeView(m, NOW + 130_000, true)).toBe("slow");
    expect(chargeView(m, NOW + OVERDUE_AFTER_MS, false)).toBe("overdue");
  });
});

describe("autoRecheckDelays", () => {
  it("runs about two minutes of back-off for a fresh marker, one check for a stale one", () => {
    const total = AUTO_RECHECK_DELAYS_MS.reduce((s, d) => s + d, 0);
    expect(total).toBeGreaterThanOrEqual(110_000);
    expect(total).toBeLessThanOrEqual(130_000);
    expect(autoRecheckDelays(0)).toBe(AUTO_RECHECK_DELAYS_MS);
    expect(autoRecheckDelays(total)).toHaveLength(1);
  });
});

describe("verifyOutcome", () => {
  it("settles only on a 200 that says SUCCEEDED", () => {
    expect(verifyOutcome(200, { status: "SUCCEEDED" }, null)).toEqual({
      kind: "succeeded",
    });
    expect(verifyOutcome(200, { status: "PENDING" }, null)).toEqual({
      kind: "wait",
      retryAfterMs: null,
    });
  });
  it("honours retryAfter from the body or the header, capped at 30 s", () => {
    expect(
      verifyOutcome(
        400,
        { error: "Payment not completed", retryAfter: 12 },
        null,
      ),
    ).toEqual({ kind: "wait", retryAfterMs: 12_000 });
    expect(verifyOutcome(429, null, "90")).toEqual({
      kind: "wait",
      retryAfterMs: 30_000,
    });
    expect(verifyOutcome(500, null, null)).toEqual({
      kind: "wait",
      retryAfterMs: null,
    });
  });
});
