/** @jest-environment node */
/**
 * The published answers about a missed session say what the code does for each
 * kind of booking: which remedy, and what its 14 days count from.
 */
import { CONSULTATION_HOST_NO_SHOW_ANSWER } from "@/lib/support/session-outcome-copy";

it("the consultation answer separates an expert who never joined (refunded after the 48-hour window) from one who left early (refunded 14 days after the confirmation)", () => {
  expect(CONSULTATION_HOST_NO_SHOW_ANSWER).toContain(
    "If your expert never joins a one-to-one consultation, we record it from the call and refund you in full automatically after a 48-hour window from our record, or sooner if you confirm the expert didn't join.",
  );
  expect(CONSULTATION_HOST_NO_SHOW_ANSWER).toContain(
    "If your expert joins but leaves early or misses too much of the session for it to count, we record it as cut short; that is confirmed after the same 48-hour window, or sooner if you confirm it, and the full refund follows automatically 14 days after the confirmation.",
  );
  // The 48-hour refund is never promised for a session the expert was partly in.
  expect(CONSULTATION_HOST_NO_SHOW_ANSWER).not.toContain(
    "isn't there for enough",
  );
});
