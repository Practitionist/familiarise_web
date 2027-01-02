/**
 * A mentorship sold in weeks reads in weeks on the expert directory, its quick
 * view and an organisation's page: the months stored beside them only round it.
 */
import { beforeAll, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { ExpertCard } from "@/app/explore/experts/components/ExpertCard";
import ExpertDetailsSheet from "@/app/explore/experts/components/ExpertDetailsSheet";
import { expertCardInclude, toExpertCard } from "@/lib/data/explore-experts";
import { toOrgPage, type OrgPageRow } from "@/lib/explore/organisation-page";
import type { IExpertCardData } from "@/types/expert";
import { projectRow } from "../fixtures/prisma-projection";

vi.mock("@/components/marketing/font", () => ({ hanken: { variable: "" } }));

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const plan = (id: string, weeks: number | null, months: number) => ({
  id,
  title: `Plan ${id}`,
  subtitle: null,
  visibility: "PUBLIC",
  archivedAt: null,
  status: "PUBLISHED",
  pricePaise: 50_000,
  durationInWeeks: weeks,
  durationInMonths: months,
  sessionsPerWeek: 1,
  emailSupport: null,
  totalSessions: 2,
  trialEnabled: false,
  trialPricePaise: 0,
});

/** The card as the directory's own reader selects and shapes it. */
const card = (...plans: ReturnType<typeof plan>[]): IExpertCardData =>
  toExpertCard(
    projectRow(
      {
        id: "ep-1",
        createdAt: new Date("2026-10-01T00:00:00Z"),
        description: null,
        domain: null,
        experience: null,
        headline: null,
        publishedRating: null,
        ratedReviewerCount: 0,
        isIndependent: true,
        isVerified: true,
        languages: [],
        reviews: [],
        subDomains: [],
        tags: [],
        user: { id: "u-1", name: "Asha", image: null },
        orgMemberships: [],
        consultationPlans: [],
        mentorshipPlans: plans,
      },
      { include: expertCardInclude },
    ) as Parameters<typeof toExpertCard>[0],
  );

it("the directory names each plan by its own length, shortest first", () => {
  render(
    <ExpertCard
      expert={card(
        plan("m1", null, 1),
        plan("w2", 2, 1),
        plan("m12", null, 12),
      )}
      index={0}
    />,
  );
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "2 weeks",
    "1 month",
    "1 year",
  ]);
});

it("the quick view prices the plan for its own length", () => {
  render(
    <ExpertDetailsSheet expert={card(plan("w2", 2, 1))} onClose={() => {}} />,
  );
  expect(screen.getByText(/Mentorship from/)).toHaveTextContent(/for 2 weeks$/);
});

it("an organisation's page says how many weeks the sessions run over", () => {
  const page = toOrgPage({
    id: "o",
    name: "Acme",
    canSponsor: false,
    brandingProfile: null,
    orgMemberships: [],
    consultationPlans: [],
    mentorshipPlans: [
      { ...plan("w2", 2, 1), description: null, expertProfile: null },
    ],
    classPlans: [],
    webinarPlans: [],
    _count: { digitalProducts: 0 },
  } satisfies OrgPageRow);
  expect(page.programs.map((program) => program.facts)).toEqual([
    "2 sessions over 2 weeks",
  ]);
});
