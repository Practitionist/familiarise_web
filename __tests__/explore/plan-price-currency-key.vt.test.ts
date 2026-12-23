/**
 * @vitest-environment node
 */

/**
 * The explore cards and the organisation member catalog name a plan price's
 * currency under `currency`, the key every other money payload uses.
 */
import { expect, it, vi } from "vitest";
import { projectRow } from "../fixtures/prisma-projection";

type Row = Record<string, unknown>;
const mockPlan = vi.hoisted(() => ({
  id: "plan-1",
  title: "Plan",
  subtitle: null,
  description: null,
  pricePaise: 50_000,
  visibility: "ORG_ONLY",
  durationInHours: 1,
  durationInMonths: 1,
  sessionsPerWeek: 1,
  emailSupport: null,
  totalSessions: 4,
  trialEnabled: false,
  trialPricePaise: 0,
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: () => ({
        findMany: async (args: Row = {}) => [projectRow(mockPlan, args)],
      }),
    },
  ),
}));

import { getOrgMemberCatalog } from "@/lib/data/org-member-catalog";
import {
  consultantCardInclude,
  toConsultantCard,
} from "@/lib/data/explore-experts";

it("names each member catalog entry's currency under `currency`", async () => {
  const entries = await getOrgMemberCatalog("org-1");

  expect(entries).toHaveLength(4);
  for (const entry of entries) {
    expect(entry).toMatchObject({ pricePaise: 50_000, currency: "INR" });
    expect(entry).not.toHaveProperty("priceCurrency");
  }
});

it("names each explore card plan's currency under `currency`", () => {
  const discoverable = {
    ...mockPlan,
    visibility: "PUBLIC",
    archivedAt: null,
    status: "PUBLISHED",
  };
  const stored = {
    id: "ep-1",
    createdAt: new Date("2026-10-01T00:00:00Z"),
    description: null,
    domain: null,
    experience: null,
    headline: null,
    isIndependent: true,
    isVerified: true,
    languages: [],
    reviews: [],
    subDomains: [],
    tags: [],
    user: { id: "u-1", name: "Asha", image: null },
    orgMemberships: [],
    consultationPlans: [discoverable],
    mentorshipPlans: [discoverable],
  };
  const card = toConsultantCard(
    projectRow(stored, { include: consultantCardInclude }) as Parameters<
      typeof toConsultantCard
    >[0],
  );

  const plans = [
    ...(card.consultationPlans ?? []),
    ...(card.mentorshipPlans ?? []),
  ];
  expect(plans).toHaveLength(2);
  for (const plan of plans) {
    expect(plan).toMatchObject({ currency: "INR" });
    expect(plan).not.toHaveProperty("priceCurrency");
  }
});
