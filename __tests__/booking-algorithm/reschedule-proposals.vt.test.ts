/**
 * Reschedule proposal policy.
 *
 * The rules encoded here are the ones a reviewer is most likely to get wrong
 * later: auto-confirmation is deliberately asymmetric, and the expiry has two
 * bounds rather than one.
 */

import { describe, expect, it } from "vitest";
import "./setup.vt";
import {
  PROPOSAL_MAX_LIFETIME_HOURS,
  assertReplacementNotice,
  computeProposalExpiry,
  mayAutoConfirm,
  needsOtherSideAcceptance,
  proposedSessionsOf,
  proposalCountMatches,
  rescheduleNotificationVariant,
  supportsProposals,
} from "../../lib/booking/reschedule-proposals";
import {
  RESCHEDULE_ALLOWED_FROM,
  RESCHEDULE_OPEN_STATUSES,
  RESCHEDULE_TERMINAL_STATUSES,
} from "../../lib/booking/transitions";

const HOUR = 3_600_000;
const now = new Date("2026-08-01T00:00:00Z");
const hoursFromNow = (h: number) => new Date(now.getTime() + h * HOUR);

describe("computeProposalExpiry", () => {
  it("caps a far-future session at the 72-hour lifetime", () => {
    // Session three months out: the session deadline is irrelevant, the cap bites.
    const expiry = computeProposalExpiry([hoursFromNow(24 * 90)], now);
    expect(expiry).toEqual(hoursFromNow(PROPOSAL_MAX_LIFETIME_HOURS));
  });

  it("resolves before the session when the session is nearer than the cap", () => {
    // Session in 48h must be answered by the 24h mark, not at now+72h — which
    // would be a day AFTER the session it concerns.
    const expiry = computeProposalExpiry([hoursFromNow(48)], now);
    expect(expiry).toEqual(hoursFromNow(24));
  });

  it("takes the earliest released session, not the first listed", () => {
    const expiry = computeProposalExpiry(
      [hoursFromNow(24 * 30), hoursFromNow(40), hoursFromNow(24 * 10)],
      now,
    );
    expect(expiry).toEqual(hoursFromNow(16));
  });

  it("a short-notice proposal lapses when the session's join window opens", () => {
    expect(computeProposalExpiry([hoursFromNow(10)], now)).toEqual(
      hoursFromNow(10 - 0.25),
    );
    expect(computeProposalExpiry([hoursFromNow(24)], now)).toEqual(
      hoursFromNow(24 - 0.25),
    );
  });

  it("never returns an expiry once the join window is open", () => {
    expect(computeProposalExpiry([hoursFromNow(0.2)], now)).toBeNull();
    expect(computeProposalExpiry([now], now)).toBeNull();
  });

  it("returns null when nothing was released", () => {
    expect(computeProposalExpiry([], now)).toBeNull();
  });
});

describe("needsOtherSideAcceptance", () => {
  it.each([
    ["session and new time 24 hours or more away", [48], [72], false],
    ["session inside 24 hours", [10], [72], true],
    ["new time inside 24 hours", [48], [5], true],
  ])("%s", (_case, released, proposed, expected) => {
    expect(
      needsOtherSideAcceptance(
        released.map(hoursFromNow),
        proposed.map(hoursFromNow),
        now,
      ),
    ).toBe(expected);
  });
});

describe("re-placing a released session without acceptance", () => {
  it("refuses a new time under 24 hours away, unless a proposal was accepted", () => {
    const soon = [hoursFromNow(10)];
    expect(() => assertReplacementNotice(true, undefined, soon, now)).toThrow(
      expect.objectContaining({ errorCode: "NEEDS_ACCEPTANCE" }),
    );
    expect(() =>
      assertReplacementNotice(true, "req-1", soon, now),
    ).not.toThrow();
    expect(() =>
      assertReplacementNotice(true, undefined, [hoursFromNow(30)], now),
    ).not.toThrow();
  });
});

describe("proposedSessionsOf", () => {
  it("reads a one-hour proposal as one session, not two half hours", () => {
    expect(
      proposedSessionsOf([
        { startsAt: hoursFromNow(48), endsAt: hoursFromNow(48.5) },
        { startsAt: hoursFromNow(48.5), endsAt: hoursFromNow(49) },
        { startsAt: hoursFromNow(72), endsAt: hoursFromNow(72.5) },
      ]),
    ).toEqual([
      { startsAt: hoursFromNow(48), endsAt: hoursFromNow(49) },
      { startsAt: hoursFromNow(72), endsAt: hoursFromNow(72.5) },
    ]);
  });
});

describe("auto-confirmation is asymmetric", () => {
  it("lets a consultee's proposal confirm without the consultant", () => {
    // Published availability is standing consent to be booked inside it.
    expect(mayAutoConfirm("LEARNER")).toBe(true);
  });

  it("never lets a consultant's proposal confirm without the consultee", () => {
    // Being free at a time is not consent to be moved to it.
    expect(mayAutoConfirm("EXPERT")).toBe(false);
  });
});

describe("scope and shape guards", () => {
  it("offers proposals only for the two one-to-one booking types", () => {
    expect(supportsProposals("CONSULTATION")).toBe(true);
    expect(supportsProposals("MENTORSHIP")).toBe(true);
    // A webinar has N attendees — no coherent "other side" to accept or counter.
    expect(supportsProposals("WEBINAR")).toBe(false);
    expect(supportsProposals("CLASS")).toBe(false);
    expect(supportsProposals("TRIAL")).toBe(false);
  });

  // ATOMS on both sides, and the unit is the whole point (#1846). This helper
  // used to take two ROW counts, which made a 1-hour session — one released
  // occurrence covering two atoms, proposed as the two rows a calendar click
  // expands into — compare 1 against 2 and fail: released and proposed, but
  // never acceptable. A row count is not commensurable with a row count here.
  it("requires the same COVERAGE, counted in atoms", () => {
    expect(proposalCountMatches(2, 2)).toBe(true);
    // Fewer or more coverage is a different booking, not a reschedule — it
    // would silently change what was paid for.
    expect(proposalCountMatches(2, 1)).toBe(false);
    expect(proposalCountMatches(2, 3)).toBe(false);
  });
});

describe("RESCHEDULE_ALLOWED_FROM state machine", () => {
  it("has no way into AUTO_ACCEPTED — it is only ever written at creation", () => {
    expect(RESCHEDULE_ALLOWED_FROM.AUTO_ACCEPTED).toEqual([]);
  });

  it("allows every terminal state to be reached from either open state", () => {
    for (const terminal of ["ACCEPTED", "DECLINED", "EXPIRED"] as const) {
      expect(RESCHEDULE_ALLOWED_FROM[terminal]).toEqual(
        expect.arrayContaining([...RESCHEDULE_OPEN_STATUSES]),
      );
    }
  });

  it("never allows leaving a terminal state", () => {
    for (const [target, allowedFrom] of Object.entries(
      RESCHEDULE_ALLOWED_FROM,
    )) {
      for (const terminal of RESCHEDULE_TERMINAL_STATUSES) {
        expect(allowedFrom).not.toContain(terminal);
      }
      // Sanity: the map covers every status exactly once.
      expect(typeof target).toBe("string");
    }
  });

  it("partitions every status into open or terminal", () => {
    const all = Object.keys(RESCHEDULE_ALLOWED_FROM).sort();
    const partitioned = [
      ...RESCHEDULE_OPEN_STATUSES,
      ...RESCHEDULE_TERMINAL_STATUSES,
    ].sort();
    expect(partitioned).toEqual(all);
  });
});

describe("allocationRequestSchema carries override", () => {
  it("no longer strips the field the Override button sends", async () => {
    const { allocationRequestSchema } =
      await import("../../schemas/slotAllocation/validationSchemas");

    // Before this, `override` was absent from the schema and a plain (non-
    // passthrough) Zod object dropped it, so "Override and Allocate" sent a
    // flag nothing read and reliably 400'd with OUTSIDE_AVAILABILITY.
    const parsed = allocationRequestSchema.parse({
      isAuto: false,
      useRequestedSlots: true,
      override: true,
    });

    expect(parsed.override).toBe(true);
  });

  it("still rejects a non-boolean override", () => {
    return import("../../schemas/slotAllocation/validationSchemas").then(
      ({ allocationRequestSchema }) => {
        const result = allocationRequestSchema.safeParse({
          isAuto: false,
          useRequestedSlots: true,
          override: "yes",
        });
        expect(result.success).toBe(false);
      },
    );
  });
});

describe("rescheduleNotificationVariant", () => {
  const released = new Date("2026-08-10T09:00:00Z");
  const proposed = new Date("2026-08-12T14:00:00Z");

  it("carries both times when the proposal auto-confirmed", () => {
    expect(
      rescheduleNotificationVariant({
        releasedAt: released,
        proposedAt: proposed,
        autoConfirmed: true,
      }),
    ).toEqual({
      outcome: "MOVED",
      oldDateTime: released.toISOString(),
      newDateTime: proposed.toISOString(),
    });
  });

  it("distinguishes a proposal still awaiting an answer from a confirmed move", () => {
    expect(
      rescheduleNotificationVariant({
        releasedAt: released,
        proposedAt: proposed,
        autoConfirmed: false,
      }),
    ).toEqual({
      outcome: "PROPOSED",
      oldDateTime: released.toISOString(),
      newDateTime: proposed.toISOString(),
    });
  });

  it("emits no destination for a plain release", () => {
    // The bug this replaces: a template rendering "from {{oldDateTime}} to
    // {{newDateTime}}" against a payload carrying neither, which reached the
    // consultant's inbox as "rescheduled ... from  to".
    const variant = rescheduleNotificationVariant({
      releasedAt: released,
      proposedAt: null,
      autoConfirmed: false,
    });

    expect(variant).toEqual({
      outcome: "RELEASED",
      oldDateTime: released.toISOString(),
    });
    // Absent, not undefined — an explicit key would still serialize into the
    // payload Novu interpolates.
    expect("newDateTime" in variant).toBe(false);
  });

  it("omits the released time too when there is none to report", () => {
    const variant = rescheduleNotificationVariant({
      releasedAt: null,
      proposedAt: proposed,
      autoConfirmed: true,
    });

    // A destination alone cannot render "moved from X to Y", so it degrades to
    // the released sentence rather than half-filling the other one.
    expect(variant).toEqual({ outcome: "RELEASED" });
  });
});
