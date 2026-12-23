/**
 * @vitest-environment node
 *
 * A Razorpay evidence draft is `Dispute.evidence` parsed as `{ action: "draft" }`
 * with no submission stamp; any other stored shape is not a draft.
 */
import { describe, expect, it } from "vitest";
import { isRazorpayEvidenceDraft } from "@/lib/payments/dispute-status";

describe("isRazorpayEvidenceDraft", () => {
  it("reads a saved draft that was never submitted", () => {
    expect(
      isRazorpayEvidenceDraft({
        evidence: { action: "draft", summary: "Booked and attended" },
        evidenceSubmittedAt: null,
      }),
    ).toBe(true);
  });

  it.each([
    ["a submitted draft", { action: "draft" }, "2031-01-02T00:00:00.000Z"],
    ["a submission", { action: "submit" }, null],
    ["a malformed action", { action: ["draft"] }, null],
    ["an array", ["draft"], null],
    ["no evidence", null, null],
  ])("refuses %s", (_label, evidence, evidenceSubmittedAt) => {
    expect(isRazorpayEvidenceDraft({ evidence, evidenceSubmittedAt })).toBe(
      false,
    );
  });
});
