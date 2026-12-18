/**
 * The reviews policy states the score thresholds and the page size the code
 * uses, read from the code's constants rather than typed into the copy.
 */
import { render, screen } from "@testing-library/react";

jest.mock("@/lib/reviews-display", () => ({
  ...jest.requireActual("@/lib/reviews-display"),
  MIN_DISTINCT_REVIEWERS: 7,
}));
jest.mock("@/lib/data/expert-reviews", () => ({
  PUBLIC_REVIEWS_PAGE_SIZE: 17,
}));

import ReviewsPolicyPage from "@/app/(pages)/reviews-policy/page";

it("renders the thresholds and the page size from the code's constants", () => {
  render(<ReviewsPolicyPage />);
  expect(
    screen.getByText(/shows once 7 different people have a counted review/),
  ).toBeVisible();
  expect(
    screen.getByText(/same rule: one vote per person, shown once 7 different/),
  ).toBeVisible();
  expect(screen.getByText(/newest first, 17 at a time/)).toBeVisible();
  expect(
    screen.getByText(/Anyone signed in can report a review/),
  ).toBeVisible();
  // A removal names a ground only when a report led to it.
  expect(
    screen.getByText(/when a report led to the removal, the notice also names/),
  ).toBeVisible();
});

it("says an account's deletion keeps the stars of its reviews and deletes their words", () => {
  render(<ReviewsPolicyPage />);
  expect(
    screen.getByText(/keep their stars, so no rating changes/),
  ).toBeVisible();
  expect(screen.getByText(/their words and earlier versions/)).toBeVisible();
});
