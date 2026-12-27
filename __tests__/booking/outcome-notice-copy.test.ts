// Invariant: a proposed-verdict notice promises only what the code does. A void
// waits for its verdict's confirmation, and its 14 days run from that
// confirmation, so no notice names a date the confirmation has not fixed; a
// make-up exists for a class only.

import { expect, it } from "vitest";
import {
  proposedNoticeCopy,
  type ProposedNoticeInput,
} from "@/lib/booking/outcome-notice-copy";

const CLOSE = "Wed, 25 Nov 2026 · 5:15 PM IST";
const base: ProposedNoticeInput = {
  outcome: "CUT_SHORT",
  side: "learner",
  booking: "consultation",
  planTitle: "Career review",
  sessionWhen: "Mon, 23 Nov 2026 · 3:30 PM IST",
  windowClosesWhen: CLOSE,
  refund: { amountText: "₹1,500.00", destination: "you" },
  priorRefund: null,
  hasRecording: false,
};
const silence = (over: Partial<ProposedNoticeInput>) =>
  proposedNoticeCopy({ ...base, ...over }).lines[1];

it("a cut-short consultation is refunded 14 days after its verdict is confirmed, with no date named", () => {
  expect(silence({})).toBe(
    `After ${CLOSE}, or sooner if you confirm it, it counts as a missed session, and we'll refund ₹1,500.00 automatically 14 days later.`,
  );
  expect(silence({ side: "host", refund: null })).toBe(
    `If nobody tells us otherwise by ${CLOSE}, it counts as a missed session, and the booking is refunded in full automatically 14 days later.`,
  );
});

it("a consultation the expert never joined is refunded at the window's close, or sooner on the learner's confirmation, with no 14-day wait", () => {
  const learner = silence({ outcome: "HOST_ABSENT" });
  const host = silence({ outcome: "HOST_ABSENT", side: "host", refund: null });
  expect(learner).toBe(
    `We'll refund ₹1,500.00 automatically after ${CLOSE}, or sooner if you confirm the expert didn't join.`,
  );
  expect(host).toBe(
    `If nobody tells us otherwise by ${CLOSE}, the booking is refunded in full and the miss is added to your reliability record, which only you and our team see.`,
  );
  expect(`${learner} ${host}`).not.toContain("14 days");
});

it("a class's make-up window is the 14 days after the confirmation, for the seat and for the host", () => {
  expect(
    silence({
      booking: "class",
      outcome: "HOST_ABSENT",
      refund: { amountText: null, destination: "you" },
    }),
  ).toBe(
    `After ${CLOSE}, or sooner if you confirm it, it counts as a missed session: the expert then has 14 days to hold a make-up, or we'll refund it automatically.`,
  );
  expect(
    silence({ booking: "class", outcome: "HOST_ABSENT", side: "host" }),
  ).toBe(
    `If nobody tells us otherwise by ${CLOSE}, it counts as a missed session: you then have 14 days to hold a make-up, or that session is refunded automatically.`,
  );
});

it("a webinar its host missed may get a new date within 3 days, and any buyer may leave meanwhile", () => {
  const refund = {
    amountText: null,
    destination: "organisation" as const,
  };
  const webinar = {
    booking: "webinar" as const,
    outcome: "HOST_ABSENT" as const,
  };
  expect(silence({ ...webinar, refund })).toBe(
    `After ${CLOSE}, or sooner if you confirm it, it counts as a missed session: you may then leave with a full refund, or wait for a new date. If the expert sets none within 3 days, we'll return it to your organisation, which paid for your seat, automatically.`,
  );
  expect(silence({ ...webinar, side: "host" })).toBe(
    `If nobody tells us otherwise by ${CLOSE}, it counts as a missed session: you then have 3 days to set a new date, and anyone may leave with a full refund. Without one, each seat booked before the session started is refunded automatically. A seat already refunded for it, or whose payment our team still has to check, is left out. If anyone disputes this in time, our team decides instead. The miss is added to your reliability record, which only you and our team see.`,
  );
  expect(silence({ ...webinar, refund, newDateUsed: true })).toBe(
    `After ${CLOSE}, or sooner if you confirm it, it counts as a missed session again, and we'll return it to your organisation, which paid for your seat, automatically.`,
  );
  expect(silence({ ...webinar, side: "host", newDateUsed: true })).toContain(
    "missed session again, and each seat booked before the session started is refunded automatically.",
  );
});

it("a webinar cut short keeps its 14 days", () => {
  expect(
    silence({ booking: "webinar", outcome: "CUT_SHORT", side: "host" }),
  ).toContain("refunded automatically 14 days later");
});

it.each([
  ["HOST_ABSENT", "learner", true, "extended", false],
  ["HOST_ABSENT", "host", true, "extended", true],
  ["HOST_ABSENT", "learner", false, "not extended", false],
  ["HOST_ABSENT", "host", false, "not extended", true],
  ["CUT_SHORT", "learner", true, null, false],
  ["CUT_SHORT", "host", true, null, false],
] as const)(
  "a plan's %s notice to the %s (plan reopens: %s) says the plan is %s, never by how many days, and names the strike to the expert: %s",
  (outcome, side, planReopens, plan, strike) => {
    const text = proposedNoticeCopy({
      ...base,
      booking: "mentorship",
      outcome,
      side,
      refund: null,
      planReopens,
    }).lines.join(" ");
    expect(text).toContain("plan");
    // Confirmed after a plan that ended 1 Feb, on 2 Feb, the new end is 9 Feb: no notice can count the days ahead.
    expect(text).not.toMatch(/\d+ days? longer|7 days|seven days/i);
    expect(/the plan is extended|your plan is extended/.test(text)).toBe(
      plan === "extended",
    );
    // A plan cancelled or refunded before the confirmation is not extended, so the promise names that condition.
    expect(
      /unless the plan is cancelled or refunded|unless it is cancelled or refunded/.test(
        text,
      ),
    ).toBe(plan === "extended");
    expect(/is not extended/.test(text)).toBe(plan === "not extended");
    expect(/reliability record/.test(text)).toBe(strike);
  },
);
