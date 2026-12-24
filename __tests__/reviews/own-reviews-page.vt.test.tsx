/**
 * "My reviews" reads only the profile its viewer owns: another learner's id
 * stops at the access check before any review is read, and the read is keyed by
 * that checked profile.
 */
import { beforeEach, expect, it, vi } from "vitest";
const mockAccess = vi.hoisted(() => vi.fn());
const mockReadOwnReviews = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: (...args: unknown[]) => mockAccess(...args),
}));
vi.mock("@/lib/own-reviews", () => ({
  readOwnReviews: (...args: unknown[]) => mockReadOwnReviews(...args),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { render, screen } from "@testing-library/react";
import { OwnReviewsList } from "@/app/dashboard/consultee/[consulteeId]/(features)/reviews/OwnReviewsList";
import { SESSION_REVIEW_ANCHOR } from "@/lib/dashboard/action-items";
import ConsulteeReviewsPage from "@/app/dashboard/consultee/[consulteeId]/(features)/reviews/page";

const MINE = "0190a000-0000-7000-8000-0000000000a1";
const THEIRS = "0190a000-0000-7000-8000-0000000000b2";
const open = (consulteeId: string) =>
  ConsulteeReviewsPage({ params: Promise.resolve({ consulteeId }) });

beforeEach(() => vi.clearAllMocks());

it("reads nothing for another learner's profile id", async () => {
  mockAccess.mockRejectedValue(new Error("NEXT_REDIRECT"));
  await expect(open(THEIRS)).rejects.toThrow("NEXT_REDIRECT");
  expect(mockAccess).toHaveBeenCalledWith("consultee", THEIRS);
  expect(mockReadOwnReviews).not.toHaveBeenCalled();
});

it("reads the viewer's own profile and lets them change their reviews", async () => {
  mockAccess.mockResolvedValue({ userId: "u1", isInspecting: false });
  mockReadOwnReviews.mockResolvedValue([]);
  const page = await open(MINE);
  expect(mockReadOwnReviews).toHaveBeenCalledWith({}, MINE);
  expect(JSON.stringify(page.props)).toContain('"canChange":true');
});

it("opens Edit on the session's page at the review form that page renders", () => {
  const appointmentId = "0190a000-0000-7000-8000-0000000000c3";
  // The delete confirmation is a responsive modal; jsdom has no media queries.
  window.matchMedia = vi.fn().mockImplementation(function (query: string) {
    return {
      matches: true,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });
  render(
    <OwnReviewsList
      appointmentsHref={`/dashboard/consultee/${MINE}/appointments`}
      canChange
      reviews={[
        {
          id: "r1",
          expert: { id: "e1", name: "Asha Rao" },
          rating: 4,
          reviewDescription: "Clear",
          createdAt: new Date("2026-12-01T00:00:00Z"),
          editedAt: null,
          isAnonymous: false,
          appointmentId,
          engagement: null,
          notCounted: false,
          status: "PUBLISHED",
          removalReason: null,
          reply: null,
        },
      ]}
    />,
  );
  // The appointment page renders SessionReviewCard under this anchor (Home's "Rate" prompt uses it too).
  expect(SESSION_REVIEW_ANCHOR).toBe("review");
  expect(screen.getByRole("link", { name: "Edit" })).toHaveAttribute(
    "href",
    `/dashboard/consultee/${MINE}/appointments/${appointmentId}#${SESSION_REVIEW_ANCHOR}`,
  );
});
