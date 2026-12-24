/**
 * #698 OB-1 — pins the completion weights so the score only moves on purpose.
 */

import { describe, expect, it, vi } from "vitest";
import {
  calculateProfileCompletion,
  PROFILE_COMPLETION_WEIGHTS,
  recomputeProfileCompletion,
  type ProfileCompletionInput,
} from "../../lib/profiles/profile-completion";

const empty: ProfileCompletionInput = {
  description: null,
  headline: null,
  experience: null,
  hasDomainDetail: false,
  hasAvailability: false,
  hasPlan: false,
  hasWorkExperience: false,
  hasImage: false,
  isVerified: false,
};

const full: ProfileCompletionInput = {
  description: "A".repeat(40),
  headline: "Senior engineer and mentor",
  experience: 8,
  hasDomainDetail: true,
  hasAvailability: true,
  hasPlan: true,
  hasWorkExperience: true,
  hasImage: true,
  isVerified: true,
};

describe("calculateProfileCompletion", () => {
  it("weights sum to exactly 100", () => {
    const total = Object.values(PROFILE_COMPLETION_WEIGHTS).reduce(
      (a, b) => a + b,
      0,
    );
    expect(total).toBe(100);
  });

  it("scores 0 for an empty profile and 100 for a complete one", () => {
    expect(calculateProfileCompletion(empty)).toBe(0);
    expect(calculateProfileCompletion(full)).toBe(100);
  });

  it("does not count a description under 40 characters", () => {
    expect(
      calculateProfileCompletion({ ...empty, description: "Too short" }),
    ).toBe(0);
    expect(
      calculateProfileCompletion({ ...empty, description: "A".repeat(40) }),
    ).toBe(PROFILE_COMPLETION_WEIGHTS.description);
  });

  it("verification and availability are the two largest single inputs after description", () => {
    expect(calculateProfileCompletion({ ...empty, isVerified: true })).toBe(
      PROFILE_COMPLETION_WEIGHTS.verified,
    );
    expect(
      calculateProfileCompletion({ ...empty, hasAvailability: true }),
    ).toBe(PROFILE_COMPLETION_WEIGHTS.availability);
  });
});

describe("recomputeProfileCompletion", () => {
  const now = new Date("2026-09-25T12:00:00.000Z");
  const ended = new Date("2026-09-20T11:00:00.000Z");
  const upcoming = new Date("2026-09-30T11:00:00.000Z");

  type CustomCount = true | { where: { endsAt: { gt: Date } } };
  interface ProfileRead {
    select: {
      _count: { select: { availabilityWindowsCustom: CustomCount } };
    };
  }

  /** A profile with nothing but custom dates, counted the way the read asks. */
  function dbWithCustomDates(
    customEnds: Date[],
    schedule: { scheduleType: string; weekly: number } = {
      scheduleType: "CUSTOM",
      weekly: 0,
    },
  ) {
    const update = vi.fn().mockResolvedValue({});
    const findUnique = vi.fn(async ({ select }: ProfileRead) => {
      const counted = select._count.select.availabilityWindowsCustom;
      return {
        description: null,
        headline: null,
        experience: null,
        scheduleType: schedule.scheduleType,
        verificationStatus: "PENDING_VERIFICATION",
        user: {
          image: null,
          profileDisplayImage: null,
          _count: { workExperiences: 0 },
        },
        _count: {
          subDomains: 0,
          tags: 0,
          availabilityWindowsWeekly: schedule.weekly,
          availabilityWindowsCustom:
            counted === true
              ? customEnds.length
              : customEnds.filter((endsAt) => endsAt > counted.where.endsAt.gt)
                  .length,
          consultationPlans: 0,
          mentorshipPlans: 0,
          webinarPlans: 0,
          classPlans: 0,
        },
      };
    });
    const db = {
      expertProfile: { findUnique, update },
    } as unknown as Parameters<typeof recomputeProfileCompletion>[0];
    return { db, update };
  }

  it("scores no availability when every custom date has ended", async () => {
    const { db, update } = dbWithCustomDates([ended, new Date(now.getTime())]);
    await expect(recomputeProfileCompletion(db, "cp-1", now)).resolves.toBe(0);
    expect(update).toHaveBeenCalledWith({
      where: { id: "cp-1" },
      data: { profileCompletionPercentage: 0 },
    });
  });

  it("scores availability while one custom date has not ended", async () => {
    const { db } = dbWithCustomDates([ended, upcoming]);
    await expect(recomputeProfileCompletion(db, "cp-1", now)).resolves.toBe(
      PROFILE_COMPLETION_WEIGHTS.availability,
    );
  });

  it("counts only the schedule the expert publishes", async () => {
    const score = async (scheduleType: string) =>
      recomputeProfileCompletion(
        dbWithCustomDates([], { scheduleType, weekly: 2 }).db,
        "cp-1",
        now,
      );
    // The weekly rows stay stored after a switch to custom dates.
    expect(await score("CUSTOM")).toBe(0);
    expect(await score("WEEKLY")).toBe(PROFILE_COMPLETION_WEIGHTS.availability);
  });
});
