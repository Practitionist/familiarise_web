/**
 * A program card shows its plan's own score once it publishes, and below the
 * gate the host's person score labelled "Instructor"; with neither it shows no star.
 */
import { render, screen } from "@testing-library/react";

import ProgramCard from "@/app/explore/programs/components/ProgramCard";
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
