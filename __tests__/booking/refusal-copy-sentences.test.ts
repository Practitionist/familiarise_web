/**
 * @vitest-environment node
 */

/** One pin per refusal sentence: each names what happened and the next step. */

import { describe, expect, it } from "vitest";
import { OccurrenceCompletionStatus } from "@prisma/client";

import { makeUpWindowRefusal } from "@/lib/booking/class-sessions";
import {
  makeUpStartDeadline,
  makeUpStartsByDeadline,
} from "@/lib/booking/misses";
import {
  CANCEL_FREEZE_LINE,
  ladderSentence,
  purchaseCancellationCopy,
} from "@/components/booking/CancellationPolicyNote";
import { PLATFORM_DEFAULT_TERMS } from "@/lib/payments/operations/cancellation-policy";
import {
  allocationFailed,
  allocationFailedWithCode,
  soldEventMoveCopy,
} from "@/lib/scheduling/allocationMessages";
import { RESCHEDULE_MIN_LEAD_HOURS } from "@/lib/booking/lead-time";
import { saveFailedTitle } from "@/components/offerings/editor/feasibility-feedback";

const IST = { zone: "Asia/Kolkata", own: true };
const NOW = new Date("2026-11-18T06:00:00Z");
const cancelled = {
  completionStatus: OccurrenceCompletionStatus.CANCELLED,
  hostCancelledAt: new Date("2026-11-10T04:30:00Z"),
  voidedAt: null,
  outcome: null,
  outcomeConfirmedAt: null,
  seatsSettledAt: null,
};
const refusal = (over: Partial<Parameters<typeof makeUpWindowRefusal>[0]>) =>
  makeUpWindowRefusal({
    source: cancelled,
    startsAt: new Date("2026-11-20T04:30:00Z"),
    now: NOW,
    bypass: false,
    viewer: IST,
    ...over,
  });

describe("MAKEUP_WINDOW_LAPSED: one sentence per condition", () => {
  it("a session outside the class", () => {
    expect(refusal({ source: null })).toBe(
      "That session isn't part of this class.",
    );
  });

  it("a session that was not cancelled or voided", () => {
    expect(
      refusal({
        source: {
          ...cancelled,
          completionStatus: OccurrenceCompletionStatus.SCHEDULED,
        },
      }),
    ).toBe("Only a session that was cancelled or voided can have a make-up.");
  });

  it("a session already refunded", () => {
    expect(refusal({ source: { ...cancelled, seatsSettledAt: NOW } })).toBe(
      "This session was already refunded, so it can no longer have a make-up.",
    );
  });

  it("past the deadline, which is 14 days from the cancellation, in the viewer's zone", () => {
    // Cancelled 10 Nov 10:00 IST, so the window closes 24 Nov 10:00 IST.
    expect(refusal({ startsAt: new Date("2026-11-25T04:30:00Z") })).toBe(
      "A make-up must start by Tue 24 Nov, 10:00 AM, 14 days after the session was cancelled. Pick an earlier time.",
    );
  });

  it("the deadline is judged on the make-up's start: on the deadline it is accepted, a half hour later it is not", () => {
    // Cancelled 10 Nov 04:30 UTC, so the last start is 24 Nov 04:30 UTC, whenever it ends.
    const deadline = makeUpStartDeadline(cancelled, NOW);
    expect(deadline.toISOString()).toBe("2026-11-24T04:30:00.000Z");
    expect(refusal({ startsAt: deadline })).toBeNull();
    expect(makeUpStartsByDeadline(deadline, deadline)).toBe(true);
    expect(
      makeUpStartsByDeadline(new Date("2026-11-24T05:00:00Z"), deadline),
    ).toBe(false);
  });

  it("the screen reads the same deadline from the dates as the page carries them, and counts from now before a void's confirmation", () => {
    expect(
      makeUpStartDeadline(
        { hostCancelledAt: "2026-11-10T04:30:00.000Z", voidedAt: null },
        NOW,
      ).toISOString(),
    ).toBe("2026-11-24T04:30:00.000Z");
    expect(
      makeUpStartDeadline(
        {
          voidedAt: "2026-11-01T12:00:00.000Z",
          outcome: "HOST_ABSENT",
          outcomeConfirmedAt: null,
        },
        NOW,
      ).toISOString(),
    ).toBe("2026-12-02T06:00:00.000Z");
  });

  it("a void whose verdict waited for a confirmation: 14 days from the confirmation, not from the void", () => {
    // Voided 1 Nov, confirmed 17 Nov 10:00 IST, so the window closes 1 Dec 10:00 IST.
    const source = {
      ...cancelled,
      completionStatus: OccurrenceCompletionStatus.VOIDED,
      hostCancelledAt: null,
      voidedAt: new Date("2026-11-01T04:30:00Z"),
      outcome: "HOST_ABSENT" as const,
      outcomeConfirmedAt: new Date("2026-11-17T04:30:00Z"),
    };
    expect(refusal({ source })).toBeNull();
    expect(
      refusal({ source, startsAt: new Date("2026-12-02T04:30:00Z") }),
    ).toBe(
      "A make-up must start by Tue 1 Dec, 10:00 AM, 14 days after the session was cancelled. Pick an earlier time.",
    );
    // Not confirmed yet: the window has not started, so a make-up within 14 days of now is accepted.
    expect(
      refusal({ source: { ...source, outcomeConfirmedAt: null } }),
    ).toBeNull();
  });

  it("a window that already closed", () => {
    expect(
      refusal({
        now: new Date("2026-11-26T00:00:00Z"),
        startsAt: new Date("2026-11-27T04:30:00Z"),
      }),
    ).toBe(
      "The make-up window closed on Tue 24 Nov, 10:00 AM, 14 days after the session was cancelled.",
    );
  });

  it("a time in the past", () => {
    expect(refusal({ startsAt: new Date("2026-11-18T05:00:00Z") })).toBe(
      "Pick a make-up time in the future.",
    );
  });

  it("a time inside the window passes", () => {
    expect(refusal({})).toBeNull();
  });
});

describe("the cancellation note names the zero tier and the freeze", () => {
  it("reads the real tiers", () => {
    expect(ladderSentence(PLATFORM_DEFAULT_TERMS)).toBe(
      "100% back with 24 hours or more notice — including before a time is agreed at all · 50% back with 2 hours or more notice · 0% back with less than 2 hours notice",
    );
  });

  it("names the 15-minute freeze on a 1:1", () => {
    expect(CANCEL_FREEZE_LINE).toBe(
      "Cancelling closes 15 minutes before a session starts.",
    );
    expect(
      purchaseCancellationCopy({
        eventKind: "individual",
        funding: { kind: "gateway" },
      }).lines,
    ).toContain(CANCEL_FREEZE_LINE);
  });

  it("states the class ladder, whatever window the plan carries, and keeps the webinar window", () => {
    const at = { eventWindowHours: 168, funding: { kind: "gateway" } } as const;
    expect(purchaseCancellationCopy({ ...at, eventKind: "class" })).toEqual({
      heading: "If you leave this class",
      lines: [
        "Leave any time: each remaining session is refunded in full with 24 hours' notice, half from 2 to 24 hours, and not within 2 hours.",
        "Sessions already held are not refunded.",
      ],
    });
    expect(
      purchaseCancellationCopy({ ...at, eventKind: "webinar" }).lines,
    ).toEqual([
      "Cancel at least 7 days before it starts and the seat is refunded in full. Inside that window the seat cannot be refunded.",
    ]);
  });
});

describe("USE_RETIME explains the inside-24-hour case", () => {
  it("a webinar", () => {
    expect(soldEventMoveCopy("webinar", RESCHEDULE_MIN_LEAD_HOURS, 3)).toBe(
      "This webinar already has 3 booked seats, so its times can't be re-planned here. Use \"Move to a new date\" on the event page: attendees are told and may leave with a full refund. Inside 24 hours of the start it can't be moved at all: cancel it instead, and everyone is refunded in full.",
    );
  });

  it("a class", () => {
    expect(soldEventMoveCopy("class", RESCHEDULE_MIN_LEAD_HOURS)).toMatch(
      /^This class already has booked seats.*"Move upcoming sessions".*A session that starts within 24 hours can't be moved: cancel that session and schedule a make-up instead\.$/,
    );
  });
});

describe("failed-save titles name the action", () => {
  it("an approval from the request callout is not titled as saving timings", () => {
    expect(
      allocationFailed("Network down", "Couldn't approve this request").title,
    ).toBe("Couldn't approve this request");
    expect(
      allocationFailedWithCode("x", "UNLISTED", "Couldn't approve this request")
        .title,
    ).toBe("Couldn't approve this request");
    expect(allocationFailed("x").title).toBe("Couldn't save timings");
  });

  it("an edit of a live plan says changes, never publish", () => {
    expect(
      saveFailedTitle({
        publish: true,
        wasPublished: true,
        notFeasible: false,
      }),
    ).toBe("Couldn't save your changes");
    expect(
      saveFailedTitle({
        publish: true,
        wasPublished: false,
        notFeasible: false,
      }),
    ).toBe("Couldn't publish");
    expect(
      saveFailedTitle({ publish: true, wasPublished: true, notFeasible: true }),
    ).toBe("Your open hours can't fit this plan");
  });
});
