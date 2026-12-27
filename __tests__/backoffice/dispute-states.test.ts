/**
 * @vitest-environment node
 */

/**
 * The Disputes pages show five states over the stored statuses, and one
 * reading of the response deadline shared by the list, the dispute page and
 * the list's summary count.
 */

import { describe, expect, it } from "vitest";
import { DisputeStatus } from "@prisma/client";

import {
  DISPUTE_STATES,
  DISPUTE_STATE_BADGE,
  DISPUTE_STATE_STATUSES,
  disputeDeadline,
  disputeStateOf,
} from "../../lib/backoffice/dispute-states";
import { disputesDueThisWeekWhere } from "../../lib/backoffice/money-list-filters";
import {
  OPEN_DISPUTE_STATUSES,
  RESPONSE_DUE_DISPUTE_STATUSES,
} from "../../lib/backoffice/queue-predicates";

const ALL_STATUSES = Object.values(DisputeStatus);
const byName = (a: string, b: string) => a.localeCompare(b);
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-10T06:00:00.000Z");
const at = (ms: number) => new Date(NOW + ms).toISOString();

describe("dispute display states", () => {
  it.each(ALL_STATUSES)("%s maps to exactly one state", (status) => {
    const holding = DISPUTE_STATES.filter((state) =>
      DISPUTE_STATE_STATUSES[state].includes(status),
    );
    expect(holding).toEqual([disputeStateOf(status)]);
  });

  it("covers every stored status and nothing else", () => {
    const mapped = DISPUTE_STATES.flatMap(
      (state) => DISPUTE_STATE_STATUSES[state],
    );
    expect([...mapped].sort(byName)).toEqual([...ALL_STATUSES].sort(byName));
  });

  it("names the five states in words", () => {
    expect(DISPUTE_STATES.map((s) => DISPUTE_STATE_BADGE[s].label)).toEqual([
      "Needs our evidence",
      "With the bank",
      "We won",
      "We lost",
      "Closed",
    ]);
  });

  it("folds the early-warning statuses into the state they behave as", () => {
    expect(disputeStateOf("WARNING_NEEDS_RESPONSE")).toBe("needs_response");
    expect(disputeStateOf("WARNING_UNDER_REVIEW")).toBe("under_review");
    expect(disputeStateOf("WARNING_CLOSED")).toBe("closed");
    expect(disputeStateOf("CHARGE_REFUNDED")).toBe("closed");
  });

  it("Needs response is the set whose deadline the badge's queue reads", () => {
    expect([...DISPUTE_STATE_STATUSES.needs_response].sort(byName)).toEqual(
      [...RESPONSE_DUE_DISPUTE_STATUSES].sort(byName),
    );
    // Every open status sits in one of the two live states.
    for (const status of OPEN_DISPUTE_STATUSES) {
      expect(["needs_response", "under_review"]).toContain(
        disputeStateOf(status),
      );
    }
  });
});

describe("the response deadline", () => {
  const waiting = (dueAt: string | null) =>
    disputeDeadline({ status: "NEEDS_RESPONSE", dueAt }, NOW);

  it("counts whole days left and reads urgent at two days or fewer", () => {
    expect(waiting(at(5 * DAY))).toMatchObject({
      text: "5 days left",
      overdue: false,
      urgent: false,
    });
    expect(waiting(at(2 * DAY))).toMatchObject({
      text: "2 days left",
      urgent: true,
    });
    expect(waiting(at(DAY / 2))).toMatchObject({
      text: "1 day left",
      urgent: true,
    });
  });

  it("reads overdue by days once the date has passed", () => {
    expect(waiting(at(-1))).toMatchObject({
      text: "Overdue by 1 day",
      overdue: true,
      urgent: true,
    });
    expect(waiting(at(-2.5 * DAY))).toMatchObject({
      text: "Overdue by 3 days",
    });
  });

  it("is absent once nothing is due from us, or with no date", () => {
    expect(waiting(null)).toBeNull();
    for (const status of ["UNDER_REVIEW", "WON", "LOST", "CLOSED"] as const) {
      expect(disputeDeadline({ status, dueAt: at(DAY) }, NOW)).toBeNull();
    }
  });

  it("marks due soon exactly the rows the summary line counts", () => {
    const where = disputesDueThisWeekWhere(new Date(NOW));
    expect(where.status).toEqual({ in: RESPONSE_DUE_DISPUTE_STATUSES });
    const cutoff = (where.dueAt as { lte: Date }).lte.getTime();
    expect(cutoff).toBe(NOW + 7 * DAY);
    for (const offset of [
      -3 * DAY,
      0,
      6.9 * DAY,
      7 * DAY,
      7 * DAY + 1,
      30 * DAY,
    ]) {
      const counted = NOW + offset <= cutoff;
      expect(waiting(at(offset))?.dueSoon).toBe(counted);
    }
  });
});
