/**
 * @vitest-environment node
 */

/** What a dispute page lists as evidence, read from the stored object, and the links into Razorpay. */

import { describe, expect, it } from "vitest";
import { readDisputeEvidence } from "../../lib/backoffice/dispute-evidence";
import {
  razorpayDisputeUrl,
  razorpayPaymentUrl,
} from "../../lib/backoffice/razorpay-links";

describe("readDisputeEvidence", () => {
  it("is null when nothing is stored", () => {
    expect(readDisputeEvidence(null)).toBeNull();
    expect(readDisputeEvidence(undefined)).toBeNull();
  });

  it("lists each kind of document sent, with the note, the amount and when", () => {
    const view = readDisputeEvidence({
      gateway: "RAZORPAY",
      action: "submit",
      summary: "The learner attended both sessions.",
      amountPaise: 150_000,
      documents: {
        proof_of_service: ["doc_A1", "doc_A2"],
        customer_communication: [],
        others: [{ type: "Chat export", document_ids: ["doc_B1"] }],
      },
      savedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(view).toEqual({
      draft: false,
      note: "The learner attended both sessions.",
      amountPaise: 150_000,
      savedAt: "2026-12-01T10:00:00.000Z",
      items: [
        { kind: "Proof of service", documentIds: ["doc_A1", "doc_A2"] },
        { kind: "Chat export", documentIds: ["doc_B1"] },
      ],
      other: [],
    });
  });

  it("marks a draft, and leaves an empty amount out", () => {
    const view = readDisputeEvidence({
      action: "draft",
      summary: "  ",
      amountPaise: null,
      documents: {},
      savedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(view).toMatchObject({
      draft: true,
      note: null,
      amountPaise: null,
      items: [],
    });
  });

  it("turns a key it does not know into a plain label and value, at either level", () => {
    const view = readDisputeEvidence({
      action: "submit",
      summary: "Note",
      shipping_carrier: "BlueDart",
      reviewed: true,
      documents: {
        proof_of_service: ["doc_A1"],
        tracking_numbers: ["TN1", "TN2"],
      },
      contact: { phone: "+91 98765 43210", tags: [] },
    });
    expect(view?.items).toEqual([
      { kind: "Proof of service", documentIds: ["doc_A1"] },
    ]);
    expect(view?.other).toEqual([
      { label: "Shipping carrier", value: "BlueDart" },
      { label: "Reviewed", value: "true" },
      { label: "Contact, phone", value: "+91 98765 43210" },
      { label: "Tracking numbers", value: "TN1, TN2" },
    ]);
  });

  it("lists the scalars of a value whose shape it does not know, never the object itself", () => {
    const view = readDisputeEvidence({
      action: "sent-by-post",
      uncategorized_text: "Legacy evidence",
    });
    expect(view?.items).toEqual([]);
    expect(view?.other).toEqual([
      { label: "Evidence, action", value: "sent-by-post" },
      { label: "Evidence, uncategorized text", value: "Legacy evidence" },
    ]);
    expect(readDisputeEvidence("posted by courier")?.other).toEqual([
      { label: "Evidence", value: "posted by courier" },
    ]);
    for (const line of view?.other ?? []) {
      expect(line.value).not.toMatch(/[{}[\]]/);
    }
  });
});

describe("Razorpay dashboard links", () => {
  it("builds the payment page from a pay_ id", () => {
    expect(razorpayPaymentUrl("pay_Q1w2e3r4t5y6u7")).toBe(
      "https://dashboard.razorpay.com/app/payments/pay_Q1w2e3r4t5y6u7",
    );
  });

  it("builds the dispute page from a disp_ id", () => {
    expect(razorpayDisputeUrl("disp_Q1w2e3r4t5y6u7")).toBe(
      "https://dashboard.razorpay.com/app/disputes/disp_Q1w2e3r4t5y6u7",
    );
  });

  it.each([null, undefined, "", "order_Q1w2e3", "mock_pay_1", "pay_../x"])(
    "draws no payment link for %j",
    (id) => {
      expect(razorpayPaymentUrl(id)).toBeNull();
    },
  );

  it("draws no dispute link for an id that is not Razorpay's", () => {
    expect(razorpayDisputeUrl("dp_external_1")).toBeNull();
    expect(razorpayDisputeUrl("pay_Q1w2e3")).toBeNull();
  });
});
