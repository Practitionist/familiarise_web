/**
 * The reviews policy states the score thresholds and the page size the code
 * uses, read from the code's constants rather than typed into the copy.
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("@/lib/reviews-display", async () => ({
  ...(await vi.importActual<typeof import("@/lib/reviews-display")>(
    "@/lib/reviews-display",
  )),
  MIN_DISTINCT_REVIEWERS: 7,
}));
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/data/expert-reviews", () => ({
  PUBLIC_REVIEWS_PAGE_SIZE: 17,
}));
vi.mock("@/lib/data/digital-product-reviews", () => ({
  PRODUCT_REVIEWS_SHOWN: 13,
}));

import ReviewsPolicyPage from "@/app/(pages)/reviews-policy/page";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";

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

it("says who can remove each kind of review, as the two doors' permissions stand", () => {
  // The expert review door takes `users.moderate`, the product one `moderation.manage`.
  expect(hasBackofficePermission("STAFF", "users.moderate")).toBe(false);
  expect(hasBackofficePermission("STAFF", "moderation.manage")).toBe(true);

  render(<ReviewsPolicyPage />);

  expect(
    screen.getByText(
      /A review of an expert can be removed only by an administrator\./,
    ),
  ).toBeVisible();
  expect(
    screen.getByText(
      /A review of a digital product can be removed by an administrator or a staff member\. We send no message/,
    ),
  ).toBeVisible();
  expect(
    screen.queryByText(/Only an administrator can remove a review/),
  ).toBeNull();
});

it("keeps the rules that hold only for experts out of what it says about products", () => {
  render(<ReviewsPolicyPage />);
  // What a product's page and its rating form do.
  expect(
    screen.getByText(/on the product's page, newest first, 13 at a time/),
  ).toHaveTextContent("They cannot be posted without a name.");
  expect(
    screen.getByText(/from the product's page or your library/),
  ).toHaveTextContent(
    "My reviews in your dashboard lists reviews of experts only.",
  );
  expect(
    screen.getByText("Sections 5 to 7 are about reviews of experts."),
  ).toBeVisible();
  expect(
    screen
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent?.split(".")[0]),
  ).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
  expect(screen.queryByText(/every review you wrote/)).toBeNull();
});
