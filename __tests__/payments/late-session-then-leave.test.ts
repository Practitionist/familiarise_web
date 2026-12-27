// @vitest-environment node
/** A session returned at a late capture is not charged again when the seat later ends. */
import { expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { occurrenceRefundKey } from "@/lib/booking/class-sessions";
import {
  sessionPrices,
  sessionReturnsBeyondSharePaise,
  type LedgerOccurrence,
} from "@/lib/booking/class-series";

const NOW = new Date("2026-12-14T12:00:00Z");
const HOUR = 3_600_000;
const row = (ordinal: number, hours: number) => {
  const startsAt = new Date(NOW.getTime() + hours * HOUR);
  return {
    id: `occ-${ordinal}`,
    ordinal,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    completionStatus: hours < 0 ? "COMPLETED" : "SCHEDULED",
  } as LedgerOccurrence;
};

// Sold sessions 2 to 4 for ₹90; 2 had started before the money was taken, so ₹30 went back.
const returnedAtCapture = {
  dedupeKey: occurrenceRefundKey("occ-2", "pay-1"),
  amountPaise: 3_000,
  metadata: null,
  status: "SUCCEEDED" as const,
};

it("keeps the returned share out of what the remaining sessions are owed", () => {
  const beyond = sessionReturnsBeyondSharePaise({
    paymentId: "pay-1",
    refunds: [returnedAtCapture],
    marker: null,
    occurrences: [row(2, -48), row(3, 48), row(4, 72)],
    prices: sessionPrices(9_000, [2, 3, 4]),
    releasedAt: NOW,
    forfeitsInProgress: false,
  });
  // The whole ₹30 belongs to session 2, so sessions 3 and 4 still return ₹60.
  expect(beyond).toBe(3_000);
});
