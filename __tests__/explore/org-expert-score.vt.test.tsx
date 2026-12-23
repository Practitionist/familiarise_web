/**
 * An organisation's public page shows each member expert's single published
 * score with its reviewers, and nothing while the score is below the gate.
 */
import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { ExpertMiniCard } from "@/app/explore/enterprise/organisations/[orgSlug]/ExpertMiniCard";

/** A member expert as `fetchOrgBySlug` selects it. */
const member = (
  publishedRating: number | null,
  ratedReviewerCount: number,
) => ({
  id: "0190a000-0000-7000-8000-0000000000e1",
  headline: "Career coach",
  publishedRating,
  ratedReviewerCount,
  isVerified: true,
  experience: 8,
  user: { name: "Asha Rao", image: null, profileDisplayImage: null },
  domain: { name: "Careers" },
});

it("shows the published score with its reviewer count", () => {
  render(<ExpertMiniCard expert={member(4.56, 7)} />);
  expect(screen.getByText(/4\.6 \(\s*7 reviewers\)/)).toBeInTheDocument();
});

it("shows no score below the gate, never 0.0", () => {
  render(<ExpertMiniCard expert={member(null, 3)} />);
  expect(screen.queryByText(/reviewers/)).toBeNull();
  expect(screen.queryByText("0.0")).toBeNull();
});
