/** @vitest-environment node */
/** What the buyer reads once their bank has decided a dispute: the same sentence in the app and by email, from their side. */
import { Liquid } from "liquidjs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("../../lib/url", () => ({ getAppUrl: () => "https://app.test" }));

import { DisputeNoticeEmail } from "@/emails/payments/DisputeNoticeEmail";
import { NOVU_WORKFLOW_TEMPLATES } from "@/lib/novu/templates";
import { NOVU_WORKFLOWS } from "@/lib/novu/workflows";
import { disputeOutcomeWords } from "@/lib/payments/dispute-outcome-words";

const WORDS = [
  [
    "LOST",
    131_924,
    "Your bank decided in your favour and gave you back ₹1,319.24.",
  ],
  [
    "LOST",
    null,
    "Your bank decided in your favour. We do not know yet how much it gave you back.",
  ],
  ["CHARGE_REFUNDED", 131_924, "Your bank gave you back ₹1,319.24."],
  [
    "CHARGE_REFUNDED",
    null,
    "Your bank gave you money back. We do not know yet how much.",
  ],
  ["CLOSED", 65_962, "Your bank closed the dispute and gave you back ₹659.62."],
  [
    "CLOSED",
    0,
    "Your bank closed the dispute without giving money back, so your payment stands.",
  ],
  [
    "CLOSED",
    null,
    "Your bank closed the dispute. We do not know yet whether it gave you money back.",
  ],
  [
    "WARNING_CLOSED",
    0,
    "Your bank closed the dispute without giving money back, so your payment stands.",
  ],
  ["WON", 0, "Your bank decided that your payment stands."],
] as const;

describe("the buyer's words for a decided dispute", () => {
  it.each(WORDS)("%s with %s taken", (status, takenPaise, words) => {
    expect(disputeOutcomeWords(status, takenPaise)).toBe(words);
  });

  it("the email says it, and never won or lost", () => {
    const html = renderToStaticMarkup(
      <DisputeNoticeEmail
        kind="RESOLVED"
        recipientName="Asha"
        amountText="₹1,319.24"
        disputeId="disp_1"
        outcome={disputeOutcomeWords("LOST", 131_924)}
        dashboardUrl="https://app.test/payments"
      />,
    );
    expect(html).toContain(WORDS[0][2]);
    expect(html).not.toMatch(/\b(won|lost|outcome)\b/i);
  });

  it("the opening email asks the buyer for no evidence and names no deadline", () => {
    const html = renderToStaticMarkup(
      <DisputeNoticeEmail
        kind="OPENED"
        recipientName="Asha"
        amountText="₹1,319.24"
        disputeId="disp_1"
        dashboardUrl="https://app.test/payments"
      />,
    );
    expect(html).not.toMatch(/evidence|due by/i);
  });

  it("the bell says it too", () => {
    const bell = NOVU_WORKFLOW_TEMPLATES.find(
      (t) => t.workflowId === NOVU_WORKFLOWS.DISPUTE_RESOLVED,
    )!;
    const read = (payload: Record<string, string>) =>
      new Liquid().parseAndRenderSync(bell.inApp.body, { payload });
    expect(read({ amount: "₹1,319.24", outcome: WORDS[0][2] })).toBe(
      WORDS[0][2],
    );
    // A bell staged by the build before this one carries a status and no outcome.
    expect(read({ amount: "₹1,319.24", status: "lost" })).toBe(
      "The dispute of ₹1,319.24 has been decided.",
    );
  });
});
