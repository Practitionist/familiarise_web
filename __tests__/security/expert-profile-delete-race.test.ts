/**
 * @vitest-environment node
 */

// A booking that lands between the history count and the plan deletes makes
// the Restrict key refuse; the owner gets a 409 to retry, never a 500. A close
// that commits takes the expert's reviews off the public review strips.

import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: vi.fn(),
  purgeReviewSurfaces: vi.fn(),
}));
vi.mock("../../lib/booking/active-appointments", () => ({
  checkActiveAppointments: vi.fn(async function () {
    return { hasActive: false };
  }),
}));
vi.mock("../../lib/collaborators/ending", () => ({
  endCollaborationsForUser: vi.fn(async () => []),
  afterCollaborationEnded: vi.fn(),
}));
vi.mock("../../lib/prisma", () => {
  const count = () => ({ count: vi.fn(async () => 0) });
  return {
    __esModule: true,
    default: {
      expertProfile: { findUnique: vi.fn() },
      consultation: count(),
      mentorship: count(),
      webinar: count(),
      class: count(),
      orgMembership: count(),
      $transaction: vi.fn(),
    },
  };
});

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { purgeReviewSurfaces } from "@/lib/data/public-cache";
import { DELETE } from "@/app/api/user/consultants/[id]/route";

const db = prisma as unknown as {
  expertProfile: { findUnique: Mock };
  $transaction: Mock;
};
const params = { params: Promise.resolve({ id: "cp-1" }) };
const call = () =>
  new NextRequest("http://localhost/api/user/consultants/cp-1", {
    method: "DELETE",
  });

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as Mock).mockResolvedValue({ user: { id: "u-1" } });
  db.expertProfile.findUnique.mockResolvedValue({
    userId: "u-1",
    deletedAt: null,
    _count: { earnings: 0, organizationEarnings: 0, payouts: 0, tdsRecords: 0 },
  });
});

it("answers 409 when a booking made after the count makes the key refuse the plan delete", async () => {
  db.$transaction.mockRejectedValueOnce(
    Object.assign(new Error("Foreign key constraint violated"), {
      code: "P2003",
    }),
  );
  const res = await DELETE(call(), params);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "BOOKING_HISTORY_BLOCKS_DELETE",
  });
});

it.each([
  ["deactivated (it has financial history)", 1],
  ["deleted (it never moved money)", 0],
])(
  "purges the review strips when the profile is %s",
  async (_case, earnings) => {
    db.expertProfile.findUnique.mockResolvedValue({
      userId: "u-1",
      deletedAt: null,
      _count: { earnings, organizationEarnings: 0, payouts: 0, tdsRecords: 0 },
    });
    db.$transaction.mockResolvedValueOnce([]);
    const res = await DELETE(call(), params);
    expect(res.status).toBe(200);
    expect(purgeReviewSurfaces).toHaveBeenCalledWith("cp-1");
  },
);
