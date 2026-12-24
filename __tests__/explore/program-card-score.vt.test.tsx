/**
 * A program card shows its plan's own score once it publishes, and below the
 * gate the host's person score labelled "Instructor"; with neither it shows no star.
 * The plan's own page shows only the plan's score, or "Not enough ratings yet".
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import ProgramCard from "@/app/explore/programs/components/ProgramCard";
import { PlanScoreLine } from "@/app/explore/programs/plans/components/PlanScoreLine";
import type { Program } from "@/lib/explore/programs";

/** A webinar plan row as the explore programs reader returns it, with the host's selected score. */
function webinar(
  plan: { publishedRating: number | null; ratedReviewerCount: number },
  host: { publishedRating: number | null; ratedReviewerCount: number } | null,
): Program {
  return {
    id: "0190a000-0000-7000-8000-0000000000p1",
    type: "webinar",
    title: "Negotiation basics",
    description: "Two hours on offers.",
    imageUrl: "/placeholder.svg",
    pricePaise: 50_000,
    durationInHours: 2,
    level: null,
    language: null,
    recordingEnabled: false,
    organizationId: null,
    webinars: [],
    collaborators: [],
    expertProfile: host && { ...host, headline: null },
    ...plan,
  } as unknown as Program;
}

it("shows the plan's own score with its reviewers once the plan publishes", () => {
  render(
    <ProgramCard
      program={webinar(
        { publishedRating: 4.62, ratedReviewerCount: 6 },
        { publishedRating: 4.1, ratedReviewerCount: 30 },
      )}
    />,
  );
  expect(screen.getByText("4.6 (6 reviewers)")).toBeInTheDocument();
  expect(screen.queryByText("Instructor")).toBeNull();
});

it("below the gate shows the host's person score labelled Instructor", () => {
  render(
    <ProgramCard
      program={webinar(
        { publishedRating: null, ratedReviewerCount: 3 },
        { publishedRating: 4.1, ratedReviewerCount: 30 },
      )}
    />,
  );
  expect(screen.getByText("Instructor")).toBeInTheDocument();
  expect(screen.getByText("4.1 (30 reviewers)")).toBeInTheDocument();
});

it("shows no star when neither the plan nor the host publishes", () => {
  render(
    <ProgramCard
      program={webinar(
        { publishedRating: null, ratedReviewerCount: 3 },
        { publishedRating: null, ratedReviewerCount: 2 },
      )}
    />,
  );
  expect(screen.queryByText(/reviewers\)/)).toBeNull();
  expect(screen.queryByText("Instructor")).toBeNull();
});

describe("the same plan on its card and on its page", () => {
  const host = { publishedRating: 4.1, ratedReviewerCount: 30 };

  it("with 4 reviewers: the card wears the host's score as Instructor, the page says not enough ratings yet", () => {
    const plan = { publishedRating: null, ratedReviewerCount: 4 };
    render(<ProgramCard program={webinar(plan, host)} />);
    expect(screen.getByText("Instructor")).toBeInTheDocument();
    render(<PlanScoreLine {...plan} />);
    expect(screen.getByText("Not enough ratings yet")).toBeInTheDocument();
  });

  it("with 5 reviewers: the card and the page both show the plan's own score", () => {
    const plan = { publishedRating: 4.62, ratedReviewerCount: 5 };
    render(<ProgramCard program={webinar(plan, host)} />);
    render(<PlanScoreLine {...plan} />);
    expect(screen.getAllByText("4.6 (5 reviewers)")).toHaveLength(2);
    expect(screen.queryByText("Instructor")).toBeNull();
    expect(screen.getByRole("link", { name: /4\.6/ })).toHaveAttribute(
      "href",
      "#reviews",
    );
  });
});
