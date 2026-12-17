/**
 * "My reviews" reads only the profile its viewer owns: another learner's id
 * stops at the access check before any review is read, and the read is keyed by
 * that checked profile.
 */
const mockAccess = jest.fn();
const mockReadOwnReviews = jest.fn();
jest.mock("@/lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: (...args: unknown[]) => mockAccess(...args),
}));
jest.mock("@/lib/own-reviews", () => ({
  readOwnReviews: (...args: unknown[]) => mockReadOwnReviews(...args),
}));
jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import ConsulteeReviewsPage from "@/app/dashboard/consultee/[consulteeId]/(features)/reviews/page";

const MINE = "0190a000-0000-7000-8000-0000000000a1";
const THEIRS = "0190a000-0000-7000-8000-0000000000b2";
const open = (consulteeId: string) =>
  ConsulteeReviewsPage({ params: Promise.resolve({ consulteeId }) });

beforeEach(() => jest.clearAllMocks());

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
