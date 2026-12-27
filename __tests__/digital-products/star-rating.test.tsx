/**
 * The card's rating badge and the product page's stars are each one image
 * named with the rating, so a screen reader reads the label, not the digits.
 */
import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import {
  RatingBadge,
  StarRating,
} from "@/components/digital-products/reviews/StarRating";
import { ratingSummaryText } from "@/lib/digital-products/review-display";

it("names the card's badge as an image with the rating and count", () => {
  render(<RatingBadge rating={{ average: 4.62, count: 12 }} />);
  expect(
    screen.getByRole("img", {
      name: "Rated 4.6 out of 5 from 12 reviews",
    }),
  ).toBeTruthy();
});

it("says a card's rating has not published yet, with no star or number", () => {
  const { container } = render(<RatingBadge rating={null} />);
  expect(container.textContent).toBe("Not enough ratings yet");
  expect(screen.queryByRole("img")).toBeNull();
});

it.each([
  [null, 0, "Not enough ratings yet"],
  [null, 1, "Not enough ratings yet · 1 review"],
  [null, 4, "Not enough ratings yet · 4 reviews"],
  [{ average: 4.6, count: 12 }, 12, "4.6 · 12 reviews"],
])("sums up %j over %i reviews", (rating, reviews, line) => {
  expect(ratingSummaryText(rating, reviews)).toBe(line);
});

it("names the product page's stars as an image with the rating", () => {
  render(<StarRating value={4.62} />);
  expect(screen.getByRole("img", { name: "4.6 out of 5 stars" })).toBeTruthy();
});
