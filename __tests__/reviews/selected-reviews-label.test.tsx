/**
 * The landing strip and the sign-in panel show selected reviews (4 stars and
 * up), and say so in the words "Selected reviews".
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("@/lib/data/home", () => ({
  getFeaturedReviews: async () => [
    {
      id: "r1",
      rating: 5,
      reviewDescription: "Clear and practical.",
      editedAt: null,
      learnerProfile: { user: { name: "Priya S." } },
      expertProfile: { user: { name: "Asha Rao" } },
    },
  ],
}));

import { TestimonialsSection } from "@/components/home/TestimonialsSection";
import { AuthSidePanel } from "@/components/auth/AuthSidePanel";
import { CreateReviewSchema } from "@/schemas/feedbacks";
import type { PublicReviewCard } from "@/schemas/public-reviews";

const review: PublicReviewCard = {
  id: "r2",
  rating: 5,
  reviewDescription: null,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  editedAt: null,
  engagement: null,
  learnerProfile: { user: { name: "Priya S." } },
  expertProfile: { user: { name: "Asha Rao" } },
};

const reviews = (reviewDescription: string | null) =>
  ["a", "b", "c"].map((id) => ({ ...review, id, reviewDescription }));

it("calls the landing strip Selected reviews", () => {
  render(<TestimonialsSection reviews={reviews("Clear and practical.")} />);
  expect(screen.getByText(/^Selected reviews:/)).toBeInTheDocument();
});

it.each([null, "", "  "])(
  "quotes nobody for a review whose text is %j",
  (reviewDescription) => {
    const { container } = render(
      <TestimonialsSection reviews={reviews(reviewDescription)} />,
    );
    expect(container).toBeEmptyDOMElement();
  },
);

it("labels the sign-in panel's review Selected reviews", async () => {
  render(await AuthSidePanel({ variant: "signin" }));
  expect(
    screen.getByRole("figure", { name: "Selected reviews" }),
  ).toHaveTextContent("Clear and practical.");
});

it.each([
  ["   ", null],
  ["", null],
  ["  Clear and practical.\n", "Clear and practical."],
  [null, null],
])("saves the review text %j as %j", (typed, saved) => {
  const parsed = CreateReviewSchema.parse({
    rating: 5,
    appointmentId: "a1",
    reviewDescription: typed,
  });
  expect(parsed.reviewDescription).toBe(saved);
});
