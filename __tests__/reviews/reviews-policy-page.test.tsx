/**
 * The reviews policy states the score thresholds and the page size the code
 * uses, read from the code's constants rather than typed into the copy.
 */
import { render, screen } from "@testing-library/react";

jest.mock("@/lib/reviews", () => ({
  MIN_RATED_CLIENTS_ONE_TO_ONE: 7,
  MIN_RATED_EVENTS_GROUP: 11,
  MIN_GROUP_RESPONSES_PER_EVENT: 13,
}));
jest.mock("@/lib/data/expert-reviews", () => ({
  PUBLIC_REVIEWS_PAGE_SIZE: 17,
}));

import ReviewsPolicyPage from "@/app/(pages)/reviews-policy/page";

it("renders the thresholds and the page size from the code's constants", () => {
  render(<ReviewsPolicyPage />);
  expect(
    screen.getByText(/score shows once 7 different clients/),
  ).toBeVisible();
  expect(screen.getByText(/at least 13 of its attendees/)).toBeVisible();
  expect(screen.getByText(/score shows once 11 events qualify/)).toBeVisible();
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
