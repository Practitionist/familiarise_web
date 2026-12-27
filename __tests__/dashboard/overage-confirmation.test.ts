/**
 * @vitest-environment jsdom
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_RECHECK_DELAYS_MS,
  MARKER_TTL_MS,
  OVERDUE_AFTER_MS,
  autoRecheckDelays,
  chargeView,
  loadMarkers,
  markServerPaid,
  markerStorageKey,
  markerVerdict,
  removeMarkers,
  updateStoredMarkers,
  upsertMarker,
  verifyOutcome,
  type OverageMarker,
} from "@/lib/dashboard/overage-confirmation";

const USER = "user_a";
const KEY = markerStorageKey(USER);
const NOW = 1_800_000_000_000;
const marker = (chargeId: string, submittedAt = NOW): OverageMarker => ({
  chargeId,
  orderId: `order_${chargeId}`,
  submittedAt,
});
const store = (user: string, markers: readonly OverageMarker[]) =>
  localStorage.setItem(markerStorageKey(user), JSON.stringify(markers));

beforeEach(() => localStorage.clear());

describe("marker store", () => {
  it("round-trips, replaces per charge and removes the key when empty", () => {
    updateStoredMarkers(USER, NOW, [], (l) => upsertMarker(l, marker("a")));
    updateStoredMarkers(USER, NOW, [], (l) => upsertMarker(l, marker("b")));
    expect(loadMarkers(USER, NOW)).toEqual([marker("a"), marker("b")]);

    const replaced = updateStoredMarkers(USER, NOW, [], (l) =>
      upsertMarker(l, marker("a", NOW + 5)),
    );
    expect(replaced.filter((m) => m.chargeId === "a")).toEqual([
      marker("a", NOW + 5),
    ]);

    updateStoredMarkers(USER, NOW, [], () => []);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("prunes markers older than seven days and writes the pruned list back", () => {
    store(USER, [marker("old", NOW - MARKER_TTL_MS), marker("fresh")]);
    expect(loadMarkers(USER, NOW)).toEqual([marker("fresh")]);
    expect(JSON.parse(localStorage.getItem(KEY) ?? "[]")).toEqual([
      marker("fresh"),
    ]);
  });

  it("drops a corrupt entry but keeps the valid ones; unparseable JSON reads as none", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([{ chargeId: "x" }, marker("ok"), "junk"]),
    );
    expect(loadMarkers(USER, NOW)).toEqual([marker("ok")]);

    localStorage.setItem(KEY, "{not json");
    expect(loadMarkers(USER, NOW)).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("survives a storage that throws, keeping the change in memory", () => {
    const get = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("SecurityError");
      });
    const set = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    expect(loadMarkers(USER, NOW)).toEqual([]);
    expect(
      updateStoredMarkers(USER, NOW, [marker("a")], (l) =>
        upsertMarker(l, marker("b")),
      ),
    ).toEqual([marker("a"), marker("b")]);
    get.mockRestore();
    set.mockRestore();
  });

  it("keeps the change in memory when the read works but the write is refused", () => {
    store(USER, [marker("a")]);
    const set = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    expect(
      updateStoredMarkers(USER, NOW, [marker("a")], (l) =>
        upsertMarker(l, marker("b")),
      ),
    ).toEqual([marker("a"), marker("b")]);
    set.mockRestore();
  });
});

describe("two tabs", () => {
  it("merge on write: a tab with a stale list never drops the other tab's marker", () => {
    // Both tabs loaded an empty list; each then records its own checkout.
    const tabX = updateStoredMarkers(USER, NOW, [], (l) =>
      upsertMarker(l, marker("a")),
    );
    const tabY = updateStoredMarkers(USER, NOW, [], (l) =>
      upsertMarker(l, marker("b")),
    );
    expect(tabX).toEqual([marker("a")]);
    expect(tabY).toEqual([marker("a"), marker("b")]);
    expect(loadMarkers(USER, NOW)).toEqual([marker("a"), marker("b")]);
  });

  it("removing a resolved marker keeps the other tab's markers, and a newer checkout for the same charge", () => {
    const stale = marker("a");
    store(USER, [
      { ...marker("a", NOW + 10), orderId: "order_a_retry" },
      marker("b"),
    ]);
    const next = updateStoredMarkers(USER, NOW, [stale], (l) =>
      removeMarkers(l, [stale]),
    );
    expect(next).toEqual([
      { ...marker("a", NOW + 10), orderId: "order_a_retry" },
      marker("b"),
    ]);
  });

  it("marks a checkout server-paid without touching other markers", () => {
    store(USER, [marker("a"), marker("b")]);
    const next = updateStoredMarkers(USER, NOW, [], (l) =>
      markServerPaid(l, marker("a")),
    );
    expect(next).toEqual([{ ...marker("a"), serverPaid: true }, marker("b")]);
    expect(loadMarkers(USER, NOW)).toEqual(next);
  });
});

describe("per account", () => {
  it("reads and changes only the signed-in account's markers", () => {
    store("user_b", [marker("theirs")]);
    expect(loadMarkers(USER, NOW)).toEqual([]);

    updateStoredMarkers(USER, NOW, [], (l) => upsertMarker(l, marker("mine")));
    updateStoredMarkers(USER, NOW, [], (l) => removeMarkers(l, l));
    expect(loadMarkers("user_b", NOW)).toEqual([marker("theirs")]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});

describe("markerVerdict", () => {
  const m = marker("a");
  const read = (status?: string) => ({
    startedAt: NOW + 1,
    charges: status ? [{ id: "a", status }] : [],
  });
  it("trusts only a read started after the checkout", () => {
    expect(markerVerdict(m, { startedAt: NOW - 1, charges: [] })).toBe(
      "pending",
    );
  });
  it("reads absent as cleared, since a refund reversal also removes an unpaid charge", () => {
    expect(markerVerdict(m, read())).toBe("cleared");
  });
  it("reads absent as paid only after verify answered SUCCEEDED", () => {
    expect(markerVerdict({ ...m, serverPaid: true }, read())).toBe("paid");
  });
  it("reads FAILED as failed and PENDING as pending", () => {
    expect(markerVerdict(m, read("FAILED"))).toBe("failed");
    expect(markerVerdict(m, read("PENDING"))).toBe("pending");
    expect(markerVerdict({ ...m, serverPaid: true }, read("PENDING"))).toBe(
      "pending",
    );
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
