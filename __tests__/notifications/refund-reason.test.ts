/**
 * Pins refundReasonLabel: the ops `refund-requested` bell shows human copy
 * while the Refund row keeps the machine string.
 *
 * Regression for the inbox that read "class session 4424e3fe-… skipped",
 * "removed from webinar aded473c-… by the attendee (100%)" and
 * "whole-event class cancellation (OTHER)".
 */

// humanize.ts reaches prisma for recipient timezones; nothing here does.
import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { refundReasonLabel } from "@/lib/novu/humanize";
import {
  cancelRefundReason,
  EXTRA_NEVER_HELD_REFUND_REASON,
  EXTRA_SHARE_REFUND_REASON,
  noticeReason,
  outageRefundNote,
  refundNote,
  STAFF_CANCEL_REFUND_REASON,
} from "@/lib/payments/operations/refund-cause";

describe("refundReasonLabel", () => {
  it("is absent when there is nothing to say, so the template drops its clause", () => {
    expect(refundReasonLabel(undefined)).toBeUndefined();
    expect(refundReasonLabel(null)).toBeUndefined();
    expect(refundReasonLabel("")).toBeUndefined();
    expect(refundReasonLabel("   ")).toBeUndefined();
  });

  it("never prints a session or event id", () => {
    expect(
      refundReasonLabel(
        "class session 4424e3fe-3e53-48ce-b8de-595b71cc6596 skipped — make-up not attended",
      ),
    ).toBe("a class session was skipped and its make-up was not attended");
    expect(
      refundReasonLabel(
        "removed from webinar aded473c-1363-40e8-a1c6-839d2dcda0ca by the attendee (100%)",
      ),
    ).toBe("removed from the webinar by the attendee (100% refund)");
    expect(
      refundReasonLabel(
        "removed from class 4424e3fe-3e53-48ce-b8de-595b71cc6596 by the organiser (50%)",
      ),
    ).toBe("removed from the class by the organiser (50% refund)");
    expect(
      refundReasonLabel(
        "left webinar aded473c-1363-40e8-a1c6-839d2dcda0ca — credits restored in full",
      ),
    ).toBe("left the webinar early; credits restored in full");
  });

  it("humanises the whole-event parenthetical instead of shouting the enum", () => {
    expect(refundReasonLabel("whole-event class cancellation (OTHER)")).toBe(
      "the whole class was cancelled (a reason the other party did not specify)",
    );
    expect(
      refundReasonLabel("whole-event webinar cancellation (MODERATION)"),
    ).toBe(
      "the whole webinar was cancelled (a moderation decision on this account)",
    );
    // The cancel route's default placeholder would read "cancelled (cancelled)".
    expect(
      refundReasonLabel("whole-event class cancellation (cancelled)"),
    ).toBe("the whole class was cancelled");
  });

  it("restates console prefixes as what they are — a manual refund", () => {
    expect(refundReasonLabel("ops refund: qa1824_partial_refund_test")).toBe(
      "manual refund issued by ops — qa1824_partial_refund_test",
    );
    expect(refundReasonLabel("admin refund: goodwill gesture")).toBe(
      "manual refund issued by ops — goodwill gesture",
    );
    expect(refundReasonLabel("admin whole-event refund: goodwill")).toBe(
      "manual whole-event refund issued by ops — goodwill",
    );
    expect(refundReasonLabel("ops refund:")).toBe(
      "manual refund issued by ops",
    );
  });

  it("translates the settle-sweep machine codes", () => {
    expect(refundReasonLabel("SESSION_VOIDED_NOT_MADE_UP")).toBe(
      "a voided session was never made up",
    );
    expect(refundReasonLabel("HOST_SESSION_NOT_MADE_UP")).toBe(
      "a cancelled session was never made up",
    );
    expect(refundReasonLabel("PLAN_ENDED_UNUSED_SESSIONS")).toBe(
      "sessions not used by the end of the plan",
    );
  });

  it("drops ledger row ids from overage credit-backs", () => {
    expect(
      refundReasonLabel(
        "overage credit-back — parent booking 4424e3fe-3e53-48ce-b8de-595b71cc6596 refunded",
      ),
    ).toBe("overage credit-back after the parent booking was refunded");
  });

  it("passes already-human copy through verbatim", () => {
    const human = [
      "mentorship not scheduled within 48 h — automatic full refund",
      STAFF_CANCEL_REFUND_REASON.MODERATION,
      "trial cancellation (100% per booking-time policy, expert-initiated)",
      "cancellation (50% per booking-time policy, learner-initiated)",
      "expert no-show (#471)",
      "Scheduled platform maintenance",
      "double-booking blocked at confirmation",
    ];
    for (const reason of human) {
      expect(refundReasonLabel(reason)).toBe(reason);
    }
  });

  it("a ban's reason names undelivered sessions, never a 100% refund of the booking", () => {
    expect(STAFF_CANCEL_REFUND_REASON.MODERATION).toBe(
      "moderation (undelivered sessions in full — platform-initiated cancellation)",
    );
  });

  it("scrubs ids from builders not yet mapped instead of printing them", () => {
    expect(
      refundReasonLabel(
        "something new 4424e3fe-3e53-48ce-b8de-595b71cc6596 happened",
      ),
    ).toBe("something new that booking happened");
  });

  it("scrubs ids in every branch, not just the fallback", () => {
    expect(
      refundReasonLabel(
        "ops refund: booking 4424e3fe-3e53-48ce-b8de-595b71cc6596 failed twice",
      ),
    ).toBe("manual refund issued by ops — booking that booking failed twice");
    expect(
      refundReasonLabel(
        "whole-event class cancellation (4424e3fe-3e53-48ce-b8de-595b71cc6596)",
      ),
    ).toBe("the whole class was cancelled (that booking)");
  });

  it("never returns an inherited property for a hostile reason", () => {
    expect(refundReasonLabel("toString")).toBe("toString");
    expect(refundReasonLabel("constructor")).toBe("constructor");
    expect(refundReasonLabel("valueOf")).toBe("valueOf");
  });
});

describe("the sentence for sessions a platform problem took", () => {
  const reason = cancelRefundReason(62.5, "learner", {
    sessions: 1,
    refundPaise: 250_000,
  });

  it.each([
    ["the whole refund", 250_000, true],
    ["what a smaller balance or a dispute left of it", 249_999, false],
    ["a part of it, though more than the session's own share", 150_000, false],
  ])("is said of %s only when it returns them in full", (_case, paid, said) => {
    expect(outageRefundNote(reason, paid)).toBe(
      said
        ? "It includes 1 session lost to a problem on our side, returned in full."
        : undefined,
    );
  });

  it("the reason gives the share the refund comes to, never as the policy's own percentage", () => {
    // A 0% tier: the whole 33.33% is the session our own problem took.
    expect(
      cancelRefundReason(33.33, "learner", {
        sessions: 1,
        refundPaise: 100_000,
      }),
    ).toBe(
      "cancellation (33.33% of the unused sessions' price, ₹1000.00 with 1 lost to a platform problem in full, learner-initiated)",
    );
    expect(cancelRefundReason(50, "learner")).toBe(
      "cancellation (50% per booking-time policy, learner-initiated)",
    );
  });

  it.each([EXTRA_NEVER_HELD_REFUND_REASON, EXTRA_SHARE_REFUND_REASON])(
    "a hand refund that settles the owed part of an extra charge still says what it is for: %s",
    (owed) => {
      const said = noticeReason({ reason: owed, settledPaise: 335_400 }, "ops");
      expect(said).toBe(owed);
      expect(refundNote(said, 335_400)).toMatch(/^This is /);
    },
  );

  it("a hand refund takes over the owed refund's cause only when it settles all of it", () => {
    const own = "support refund";
    expect(noticeReason({ reason, settledPaise: 250_000 }, own)).toBe(reason);
    expect(noticeReason({ reason, settledPaise: 10_000 }, own)).toBe(own);
  });

  it("a refund with no such session never says it", () => {
    const plain = cancelRefundReason(100, "staff", {
      sessions: 0,
      refundPaise: 250_000,
    });
    expect(plain).toBe(cancelRefundReason(100, "staff"));
    expect(outageRefundNote(plain, 250_000)).toBeUndefined();
  });
});
