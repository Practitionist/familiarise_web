/** What a plan's verdict notices promise once the plan is cancelled, and what a second missed session in a row adds. */
import { expect, it } from "vitest";
import {
  proposedNoticeCopy,
  type ProposedNoticeInput,
} from "@/lib/booking/outcome-notice-copy";

const input: ProposedNoticeInput = {
  outcome: "HOST_ABSENT",
  side: "learner",
  booking: "mentorship",
  planTitle: "Weekly coaching",
  sessionWhen: "3 Jan, 10:00",
  windowClosesWhen: "6 Jan, 11:00",
  refund: null,
  priorRefund: null,
  hasRecording: false,
  planReopens: false,
};
const said = (over: Partial<ProposedNoticeInput>) =>
  proposedNoticeCopy({ ...input, ...over }).lines.join(" ");

it.each(["HOST_ABSENT", "CUT_SHORT"] as const)(
  "a %s session of a cancelled plan is refunded, and never goes back to the plan",
  (outcome) => {
    for (const side of ["learner", "host"] as const) {
      expect(said({ outcome, side, planCancelled: true })).toContain(
        "what was paid for the session is refunded, because the plan was cancelled before its result was known",
      );
      expect(said({ outcome, side, planCancelled: true })).not.toMatch(
        /allowance|goes back|extended/,
      );
    }
  },
);

it.each(["HOST_ABSENT", "CUT_SHORT"] as const)(
  "a %s session of a cancelled plan paid in credit is reviewed by the team, and no refund is promised",
  (outcome) => {
    for (const side of ["learner", "host"] as const) {
      const words = said({
        outcome,
        side,
        planCancelled: true,
        creditReviewed: true,
      });
      expect(words).toContain(
        "our team reviews the credit return for the session, because the plan was cancelled before its result was known",
      );
      expect(words).not.toMatch(/refunded/);
    }
  },
);

it("tells a learner who missed a second session in a row what is left and how to stop", () => {
  const line =
    "That is 2 sessions in a row you missed. 6 sessions are left on your plan. If you can't go on, cancel the plan from your booking: the sessions not yet held are refunded on its cancellation terms.";
  const missed = { outcome: "LEARNER_ABSENT", missedInARow: 2 } as const;
  expect(said({ ...missed, sessionsLeft: 6 })).toContain(line);
  expect(said({ ...missed, sessionsLeft: 6, side: "host" })).not.toContain(
    "in a row",
  );
  expect(said({ ...missed, missedInARow: 1, sessionsLeft: 6 })).not.toContain(
    "in a row",
  );
  expect(said({ ...missed, sessionsLeft: 0 })).not.toContain("in a row");
});
