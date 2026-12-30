/** The support, profile record, moderation report, digital product, waitlist and referral models `scrubUser` touches, answering as for a user with no history. */
import { vi } from "vitest";
export function supportScrubModels() {
  const none = () =>
    vi.fn(async function () {
      return { count: 0 };
    });
  return {
    // The scrub's locked read of the person's memberships: none unless a test says otherwise.
    $queryRaw: vi.fn(async (..._a: unknown[]) => [] as unknown[]),
    moderationReport: { updateMany: none() },
    moderationAction: { updateMany: none() },
    supportCase: { updateMany: none() },
    supportCaseMessage: { updateMany: none() },
    supportCaseEvidenceRequest: { updateMany: none() },
    supportCaseAttachment: {
      findMany: vi.fn(async () => []),
      updateMany: none(),
    },
    digitalProduct: { findMany: vi.fn(async () => []), updateMany: none() },
    digitalProductAsset: {
      findMany: vi.fn(async () => []),
      updateMany: none(),
    },
    digitalProductDownload: { deleteMany: none() },
    digitalProductPurchase: { deleteMany: none() },
    digitalProductReport: { updateMany: none() },
    digitalProductReview: {
      findMany: vi.fn(async () => []),
      updateMany: none(),
    },
    appointmentWaitlist: { deleteMany: none() },
    windowBackupInterest: { deleteMany: none() },
    referral: { updateMany: none() },
    workExperience: { deleteMany: none() },
    education: { deleteMany: none() },
    achievement: { deleteMany: none() },
    onboardingDraft: { deleteMany: none() },
    twoFactor: { deleteMany: none() },
    verification: { deleteMany: none() },
    expertProfileVerification: { updateMany: none() },
    platformFeedback: { updateMany: none() },
    staffProfile: { updateMany: none() },
    adminProfile: { updateMany: none() },
  };
}
