/**
 * An organisation's public page shows each member expert's single published
 * score with its reviewers, and nothing while the score is below the gate.
 */
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { PeopleSection } from "@/app/explore/enterprise/organisations/[orgSlug]/PeopleSection";
import type { OrgPagePerson } from "@/lib/explore/organisation-page";

vi.mock("@/components/explore/ExpertMiniCard", () => ({
  ExpertFace: () => null,
}));

const member = (rating: number | null, reviewers: number): OrgPagePerson => ({
  id: "0190a000-0000-7000-8000-0000000000e1",
  name: "Asha Rao",
  image: null,
  role: "Careers",
  about: "Career coach",
  years: 8,
  rating,
  reviewers,
  topic: "Careers",
  call: null,
});

it("shows the published score with its reviewer count", () => {
  render(<PeopleSection people={[member(4.56, 7)]} />);
  expect(screen.getByText(/4\.6 \(\s*7 reviewers\)/)).toBeInTheDocument();
});

it("shows no score below the gate, never 0.0", () => {
  render(<PeopleSection people={[member(null, 3)]} />);
  expect(screen.queryByText(/reviewers/)).toBeNull();
  expect(screen.queryByText("0.0")).toBeNull();
});
