/**
 * @jest-environment node
 */

/**
 * A seller's new-review bell lands on its review: the item carries the anchor,
 * and the seller's own listing opens to them on or off sale, never taken down.
 */
import { renderToStaticMarkup } from "react-dom/server";

jest.mock("server-only", () => ({}));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import { ReviewItem } from "@/components/digital-products/reviews/ReviewItem";
import { sellerOpensProductWhere } from "@/lib/digital-products/seller";

it("anchors each review at review-<id>", () => {
  const html = renderToStaticMarkup(
    <ReviewItem
      productId="dp_1"
      sellerName="Hannah"
      review={{
        id: "rv_1",
        rating: 4,
        body: null,
        authorName: "Priya S.",
        createdAt: new Date("2026-12-01T00:00:00Z"),
        edited: false,
        reply: null,
      }}
    />,
  );
  expect(html).toContain('id="review-rv_1"');
});

it("opens a published or archived, never taken-down, listing to its expert or catalogue manager", () => {
  expect(sellerOpensProductWhere("u_1")).toEqual({
    status: { in: ["PUBLISHED", "ARCHIVED"] },
    takenDownAt: null,
    OR: [
      { consultantProfile: { userId: "u_1" } },
      {
        consultantProfileId: null,
        organization: {
          memberships: {
            some: {
              userId: "u_1",
              status: "ACTIVE",
              role: { in: ["OWNER", "MAINTAINER", "MANAGER"] },
            },
          },
        },
      },
    ],
  });
});
