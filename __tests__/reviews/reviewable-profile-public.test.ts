/**
 * @vitest-environment node
 */

/**
 * Each reviewable session says whether the expert's public profile is served,
 * by the profile page's gate, without sending the verification status itself.
 */

import { expect, it, vi } from "vitest";
const findMany = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: (...a: unknown[]) => findMany(...a) },
    orgMembership: { findMany: vi.fn(async () => []) },
    // No ended room is waiting for Stream's record.
    meeting: { findMany: vi.fn(async () => []) },
    expertReview: { findMany: vi.fn(async () => []) },
  },
}));

import { listReviewableSessions } from "@/lib/reviews";

const consultation = (
  id: string,
  verificationStatus: string,
  deletedAt: Date | null,
) => ({
  id,
  appointmentType: "CONSULTATION",
  webinarId: null,
  classId: null,
  organizationId: null,
  consultation: {
    consultationPlan: {
      title: "Career consultation",
      expertProfileId: `cp_${id}`,
      expertProfile: {
        verificationStatus,
        deletedAt,
        user: { name: `Expert ${id}` },
      },
    },
  },
  mentorship: null,
  trial: null,
  webinar: null,
  class: null,
  occurrences: [{ endsAt: new Date("2026-11-10T06:30:00.000Z") }],
});

it("marks only a VERIFIED, live profile as public, and ships no status", async () => {
  findMany.mockResolvedValue([
    consultation("pending", "PENDING_VERIFICATION", null),
    consultation("verified", "VERIFIED", null),
    consultation("deleted", "VERIFIED", new Date("2026-11-19T00:00:00.000Z")),
  ]);

  const sessions = await listReviewableSessions("ce_daniel", "u_daniel");

  expect(sessions.map((s) => [s.appointmentId, s.profileIsPublic])).toEqual([
    ["pending", false],
    ["verified", true],
    ["deleted", false],
  ]);
  expect(JSON.stringify(sessions)).not.toMatch(
    /verificationStatus|PENDING_VERIFICATION|deletedAt/,
  );
  const select = findMany.mock.calls[0][0].select;
  for (const profile of [
    select.consultation.select.consultationPlan.select.expertProfile,
    select.mentorship.select.mentorshipPlan.select.expertProfile,
    select.trial.select.expertProfile,
    select.webinar.select.webinarPlan.select.expertProfile,
    select.class.select.classPlan.select.expertProfile,
  ]) {
    expect(profile.select).toMatchObject({
      verificationStatus: true,
      deletedAt: true,
    });
  }
});
