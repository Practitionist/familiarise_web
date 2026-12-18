/** The support, profile record, moderation report, digital product, waitlist and referral models `scrubUser` touches, answering as for a user with no history. */
export function supportScrubModels() {
  const none = () => jest.fn(async () => ({ count: 0 }));
  return {
    moderationReport: { updateMany: none() },
    moderationAction: { updateMany: none() },
    supportCase: { updateMany: none() },
    supportCaseMessage: { updateMany: none() },
    supportCaseEvidenceRequest: { updateMany: none() },
    supportCaseAttachment: {
      findMany: jest.fn(async () => []),
      updateMany: none(),
    },
    digitalProduct: { findMany: jest.fn(async () => []), updateMany: none() },
    digitalProductAsset: {
      findMany: jest.fn(async () => []),
      updateMany: none(),
    },
    digitalProductDownload: { deleteMany: none() },
    digitalProductPurchase: { deleteMany: none() },
    digitalProductReport: { updateMany: none() },
    digitalProductReview: {
      findMany: jest.fn(async () => []),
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
    expertProfileVerification: { updateMany: none() },
    platformFeedback: { updateMany: none() },
    staffProfile: { updateMany: none() },
    adminProfile: { updateMany: none() },
  };
}
