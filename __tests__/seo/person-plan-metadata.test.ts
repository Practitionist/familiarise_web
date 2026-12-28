/**
 * @vitest-environment node
 */

/** A call or mentorship plan the viewer may not see must not name or picture itself in a link preview. */
import { beforeEach, expect, it, vi } from "vitest";

const canView = vi.hoisted(() => vi.fn());
const plan = vi.hoisted(() => ({
  id: "p-1",
  title: "Private plan",
  imageUrl: "https://cdn.example/private.webp",
  expertProfile: { user: { name: "Asha" } },
}));

vi.mock("@/lib/data/plan-details", () => ({
  getConsultationPlanDetail: async () => plan,
  getMentorshipPlanDetail: async () => plan,
  getPlanBuyBlockedFor: vi.fn(),
}));
vi.mock("@/lib/data/plan-viewable", () => ({ canViewPlanDetail: canView }));
vi.mock("@/lib/auth-server", () => ({ getOptionalSession: async () => null }));
vi.mock("@/lib/prisma", () => ({ default: {} }));
vi.mock("@/lib/trials/plan-offer", () => ({ trialOfferFor: vi.fn() }));
vi.mock(
  "@/app/explore/programs/plans/consultations/[consultationPlanId]/components/ConsultationDetails",
  () => ({ ConsultationDetails: () => null }),
);
vi.mock(
  "@/app/explore/programs/plans/mentorships/[mentorshipPlanId]/components/MentorshipDetails",
  () => ({ MentorshipDetails: () => null }),
);

import { generateMetadata as call } from "@/app/explore/programs/plans/consultations/[consultationPlanId]/page";
import { generateMetadata as mentorship } from "@/app/explore/programs/plans/mentorships/[mentorshipPlanId]/page";

const both = () =>
  Promise.all([
    call({ params: Promise.resolve({ consultationPlanId: "p-1" }) }),
    mentorship({ params: Promise.resolve({ mentorshipPlanId: "p-1" }) }),
  ]);

beforeEach(() => canView.mockReset());

it("pictures a plan anyone may see", async () => {
  canView.mockResolvedValue(true);
  for (const meta of await both()) {
    expect(JSON.stringify(meta.openGraph)).toContain("private.webp");
  }
});

it("says nothing about a hidden plan", async () => {
  canView.mockResolvedValue(false);
  for (const meta of await both()) {
    expect(JSON.stringify(meta)).not.toMatch(/Private plan|private\.webp|Asha/);
    expect(meta.robots).toEqual({ index: false, follow: false });
  }
});
