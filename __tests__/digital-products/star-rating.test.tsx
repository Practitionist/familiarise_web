/**
 * The card's rating badge and the product page's stars are each one image
 * named with the rating, so a screen reader reads the label, not the digits.
 */
import { render, screen } from "@testing-library/react";

import {
  RatingBadge,
  StarRating,
} from "@/components/digital-products/reviews/StarRating";

it("names the card's badge as an image with the rating and count", () => {
  render(<RatingBadge rating={{ average: 4.62, count: 12 }} />);
  expect(
    screen.getByRole("img", {
      name: "Rated 4.6 out of 5 from 12 reviews",
    }),
  ).toBeTruthy();
});

it("names the product page's stars as an image with the rating", () => {
  render(<StarRating value={4.62} />);
  expect(screen.getByRole("img", { name: "4.6 out of 5 stars" })).toBeTruthy();
});
