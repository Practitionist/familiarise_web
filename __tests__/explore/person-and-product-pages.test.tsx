/**
 * The call and mentorship pages with a full plan, a partial one and almost
 * nothing: every section the plan has content for, and none it does not.
 */
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

// The section menu watches scrolling, which jsdom cannot.
vi.stubGlobal(
  "IntersectionObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));
vi.mock("@/components/pricing/BuyerPriceProvider", () => ({
  useBuyerPrice: () => ({
    formatBuyerPriceLabel: (paise: number) => `₹${paise / 100}`,
  }),
  BuyerPrice: ({ paise }: { paise: number }) => <>₹{paise / 100}</>,
}));

import { ConsultationDetails } from "@/app/explore/programs/plans/consultations/[consultationPlanId]/components/ConsultationDetails";
import { MentorshipDetails } from "@/app/explore/programs/plans/mentorships/[mentorshipPlanId]/components/MentorshipDetails";

const bare = {
  id: "plan-1",
  title: "Interview practice",
  pricePaise: 130_000,
  level: null,
  language: "",
  learningOutcomes: [],
  targetAudience: [],
  whatsIncluded: [],
  faqs: [],
  topics: [],
  materials: [],
  expertProfile: {
    id: "cp-1",
    verificationStatus: "VERIFIED",
    user: { name: "Farah Shaikh", image: null, workExperiences: [] },
  },
};
const partial = { ...bare, description: "We practise the round." };
const full = {
  ...partial,
  subtitle: "One hour together",
  learningOutcomes: ["Answer calmly"],
  targetAudience: ["Freshers"],
  whatsIncluded: ["A list to rework"],
  prerequisites: "A quiet room",
  faqs: [{ id: "f1", question: "Will it be recorded?", answer: "No." }],
  expertProfile: {
    ...bare.expertProfile,
    publishedRating: 4.7,
    ratedReviewerCount: 9,
  },
};

const headings = () =>
  screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
const links = (name: string) =>
  screen.getAllByRole("link", { name }).map((a) => a.getAttribute("href"));

const call = (plan: object) =>
  render(
    <ConsultationDetails plan={{ durationInHours: 1, ...plan } as never} />,
  );
const mentorship = (plan: object) =>
  render(
    <MentorshipDetails
      plan={
        {
          durationInMonths: 3,
          sessionsPerWeek: 1,
          totalSessions: 12,
          sessionDurationInHours: 1,
          trialDurationMinutes: 30,
          trialPricePaise: 50_000,
          expertProfileId: "cp-1",
          mentorshipContents: [],
          ...plan,
        } as never
      }
      fullyBooked={false}
      trialOffer={null}
    />,
  );

describe("the call page", () => {
  it("shows every section of a full plan inside one main", () => {
    const { container } = call(full);
    expect(container.querySelectorAll("main")).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(headings()).toEqual([
      "What the hour looks like",
      "About this consultation",
      "What you’ll learn",
      "Who it’s for",
      "What’s included",
      "Before the call",
      "If plans change",
      "Questions",
      "Your expert",
    ]);
    expect(links("Pick a slot")).toContain(
      "/explore/experts/cp-1?tab=consultation&plan=plan-1&action=book",
    );
    expect(screen.getByText(/rating, from 9 reviewers/)).toBeTruthy();
  });

  it("leaves out what a partial or bare plan has nothing for", () => {
    const view = call(partial);
    expect(headings()).toContain("About this consultation");
    expect(headings()).not.toContain("Questions");
    view.unmount();
    call(bare);
    expect(headings()).toEqual([
      "What the hour looks like",
      "If plans change",
      "Your expert",
    ]);
    expect(screen.queryByText(/reviewer/)).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
  });
});

describe("the mentorship page", () => {
  it("draws the plan's own sessions and offers no trial it does not have", () => {
    const { container } = mentorship(full);
    expect(container.querySelectorAll("main")).toHaveLength(1);
    expect(screen.getByText(/1 session a week, 12 in all/)).toBeTruthy();
    expect(
      screen.getByText("Session 1 of 12: 1 hour with Farah."),
    ).toBeTruthy();
    expect(headings()).toContain("Refunds and changes");
    expect(screen.queryByText(/trial/i)).toBeNull();
    expect(links("Start mentorship")).toContain(
      "/checkout/plans/mentorship/plan-1",
    );
  });

  it("keeps only the fixed sections for a bare plan", () => {
    mentorship(bare);
    expect(headings()).toEqual([
      "What a month looks like",
      "Refunds and changes",
      "Your mentor",
    ]);
  });
});
