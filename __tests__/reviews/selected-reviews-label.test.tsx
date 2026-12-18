/**
 * The landing strip and the sign-in panel show selected reviews (4 stars and
 * up), and say so in the words "Selected reviews".
 */
import { render, screen } from "@testing-library/react";

jest.mock("framer-motion", () => ({
  motion: { div: (props: object) => <div {...props} /> },
}));
jest.mock("@/lib/data/home", () => ({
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

it("heads the landing strip Selected reviews", () => {
  render(<TestimonialsSection reviews={[]} isLoading={false} />);
  expect(
    screen.getByRole("region", { name: "Selected reviews" }),
  ).toBeInTheDocument();
});

it("labels the sign-in panel's review Selected reviews", async () => {
  render(await AuthSidePanel({ variant: "signin" }));
  expect(
    screen.getByRole("figure", { name: "Selected reviews" }),
  ).toHaveTextContent("Clear and practical.");
});
