/** A verdict on a session of a class cancelled after it promises neither a make-up nor its lapse refund. */
import { expect, it } from "vitest";
import {
  proposedNoticeCopy,
  type ProposedNoticeInput,
} from "@/lib/booking/outcome-notice-copy";

const input: ProposedNoticeInput = {
  outcome: "HOST_ABSENT",
  side: "learner",
  booking: "class",
  planTitle: "Chess basics",
  sessionWhen: "3 Jan, 10:00",
  windowClosesWhen: "6 Jan, 11:00",
  refund: { amountText: null, destination: "you" },
  priorRefund: null,
  hasRecording: false,
};
const said = (over: Partial<ProposedNoticeInput>) =>
  proposedNoticeCopy({ ...input, ...over }).lines[1];

it.each(["learner", "host"] as const)(
  "the %s hears that the session was missed and that no make-up comes",
  (side) => {
    expect(said({ side, classCancelled: true })).toMatch(
      /it counts as a missed session, with no make-up because the class was cancelled\.$/,
    );
    expect(said({ side, classCancelled: true })).not.toMatch(/refund|14 days/);
    expect(said({ side })).toMatch(/days to hold a make-up/);
  },
);

it("a learner already refunded for the session still hears that", () => {
  expect(said({ classCancelled: true, priorRefund: "refunded" })).toMatch(
    /has already been refunded/,
  );
});
