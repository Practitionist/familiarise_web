/**
 * The expert's Reviews page lists each own class and webinar plan: its
 * published score with its reviewers, or "Not enough ratings yet" with its
 * progress to 5, and a link to the reviews on the plan's page.
 */
import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { PlanScores } from "@/app/dashboard/consultant/[consultantId]/(features)/reviews/PlanScores";
import type { OwnPlanScore } from "@/lib/reviews-inbox";

const plans: OwnPlanScore[] = [
  {
    kind: "class",
    id: "0190a000-0000-7000-8000-0000000000c1",
    title: "Data storytelling",
    publishedRating: 4.44,
    ratedReviewerCount: 9,
  },
  {
    kind: "webinar",
    id: "0190a000-0000-7000-8000-0000000000b1",
    title: "Negotiation basics",
    publishedRating: null,
    ratedReviewerCount: 4,
  },
];

it("shows a published plan's score and reviewers, and a plan below the gate its progress, each linking to its reviews", () => {
  render(<PlanScores plans={plans} />);
  expect(screen.getByText("4.4")).toBeInTheDocument();
  expect(screen.getByText("From 9 reviewers")).toBeInTheDocument();
  expect(
    screen.getByText("Not enough ratings yet (4 of 5 reviewers)"),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("link", { name: "Data storytelling" }),
  ).toHaveAttribute(
    "href",
    "/explore/programs/plans/classes/0190a000-0000-7000-8000-0000000000c1#reviews",
  );
  expect(
    screen.getByRole("link", { name: "Negotiation basics" }),
  ).toHaveAttribute(
    "href",
    "/explore/programs/plans/webinars/0190a000-0000-7000-8000-0000000000b1#reviews",
  );
});

it("renders nothing for an expert with no class or webinar plan", () => {
  const { container } = render(<PlanScores plans={[]} />);
  expect(container).toBeEmptyDOMElement();
});
