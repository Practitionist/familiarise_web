/**
 * The three review controls send what their routes parse: the buyer's rating
 * form, the seller's reply box and report box, and the staff doors' reason.
 */
import { describe, expect, it } from "vitest";
import {
  ownReviewRequest,
  reviewReplyRequest,
  reviewReportRequest,
  staffReviewRequest,
} from "@/lib/digital-products/review-requests";
import {
  productReviewReplySchema,
  productReviewReportSchema,
  productReviewSchema,
} from "@/schemas/digital-product-reviews";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { MAX_TEXT_LENGTH } from "@/lib/validation/input-limits";

describe("the buyer's rating form", () => {
  it("sends a 1 to 5 star rating and its text to the product's review route", () => {
    const { url, body } = ownReviewRequest("dp/1", {
      rating: 4,
      body: " Clear notes \n",
    });
    expect(url).toBe("/api/digital-products/dp%2F1/review");
    expect(productReviewSchema.parse(body)).toEqual({
      rating: 4,
      body: "Clear notes",
    });
  });

  it("sends blank text as none, which the route stores as null", () => {
    const { body } = ownReviewRequest("dp_1", { rating: 5, body: "   " });
    expect(productReviewSchema.parse(body)).toEqual({ rating: 5, body: null });
  });

  it("is refused without a star chosen, above five stars, or past the text limit", () => {
    expect(
      productReviewSchema.safeParse(
        ownReviewRequest("p", { rating: 0, body: "" }).body,
      ).success,
    ).toBe(false);
    expect(productReviewSchema.safeParse({ rating: 6 }).success).toBe(false);
    expect(productReviewSchema.safeParse({ rating: 4.5 }).success).toBe(false);
    const long = "x".repeat(MAX_TEXT_LENGTH + 1);
    expect(
      productReviewSchema.safeParse(
        ownReviewRequest("p", { rating: 3, body: long }).body,
      ).success,
    ).toBe(false);
  });
});

describe("the seller's reply and report", () => {
  it("sends the reply to the review's reply route", () => {
    const { url, body } = reviewReplyRequest("dp_1", "rv_1", "Thank you");
    expect(url).toBe("/api/digital-products/dp_1/reviews/rv_1/reply");
    expect(productReviewReplySchema.parse(body)).toEqual({ body: "Thank you" });
    expect(
      productReviewReplySchema.safeParse(
        reviewReplyRequest("a", "b", "  ").body,
      ).success,
    ).toBe(false);
  });

  it("sends a report the route takes from 10 characters, the box's own minimum", () => {
    const { url, body } = reviewReportRequest("dp_1", "rv_1", "Not about it");
    expect(url).toBe("/api/digital-products/dp_1/reviews/rv_1/report");
    expect(productReviewReportSchema.parse(body)).toEqual({
      reason: "Not about it",
    });
    expect(
      productReviewReportSchema.safeParse(
        reviewReportRequest("a", "b", "too short").body,
      ).success,
    ).toBe(false);
  });
});

describe("the staff doors", () => {
  it.each(["remove", "dismiss-report", "remove-reply"] as const)(
    "%s sends a trimmed reason the door parses",
    (door) => {
      const { url, body } = staffReviewRequest("rv/1", door, "  Spam link  ");
      expect(url).toBe(`/api/admin/digital-product-reviews/rv%2F1/${door}`);
      expect(opsReasonSchema.parse(body.reason)).toBe("Spam link");
    },
  );
});
