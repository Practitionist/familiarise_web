import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import ExpertMiniCard from "@/components/explore/ExpertMiniCard";
import type { IExpertCardData } from "@/types/expert";

const expert: IExpertCardData = {
  id: "e1",
  rating: null,
  headline: "Ten years of hiring",
  experience: 10,
  description: null,
  createdAt: new Date("2026-01-01"),
  isVerified: true,
  user: {
    id: "u1",
    name: "Hannah Rao",
    image: null,
    workExperiences: [
      {
        title: "Recruiter",
        company: "Acme",
        companyDomain: null,
        isCurrent: true,
      },
    ],
  },
  domain: { id: "d1", name: "Business" },
  subDomains: [],
  tags: [],
  consultationPlans: [
    { id: "p1", title: "Call", pricePaise: 50_000, durationInHours: 0.5 },
  ],
};

describe("expert mini card", () => {
  it("shows the current role, the price and the session length", () => {
    render(<ExpertMiniCard expert={expert} />);
    expect(screen.getByText("Recruiter, Acme")).toBeTruthy();
    expect(screen.getByText("₹500")).toBeTruthy();
    expect(screen.getByText("for 30 min")).toBeTruthy();
  });

  it("says when the latest job is a past one", () => {
    const past = structuredClone(expert);
    past.user.workExperiences![0].isCurrent = false;
    render(<ExpertMiniCard expert={past} />);
    expect(screen.getByText("Formerly Recruiter, Acme")).toBeTruthy();
  });

  it("prints no score before one is published", () => {
    render(<ExpertMiniCard expert={expert} />);
    expect(screen.queryByText(/reviewer/)).toBeNull();
  });
});
