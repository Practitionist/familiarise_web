import prisma from "@/lib/prisma";
import { ExpertVerificationStatus } from "@prisma/client";

/**
 * Check if a consultant is verified
 * @param consultantProfileId - The consultant profile ID
 * @returns Object with isVerified status and verification details
 */
export async function checkConsultantVerification(
  consultantProfileId: string,
): Promise<{
  isVerified: boolean;
  status: ExpertVerificationStatus;
  message?: string;
}> {
  const profile = await prisma.expertProfile.findUnique({
    where: { id: consultantProfileId },
    select: {
      verificationStatus: true,
      isVerified: true,
    },
  });

  if (!profile) {
    return {
      isVerified: false,
      status: ExpertVerificationStatus.PENDING_VERIFICATION,
      message: "Consultant profile not found",
    };
  }

  if (profile.verificationStatus !== ExpertVerificationStatus.VERIFIED) {
    const statusMessages: Record<ExpertVerificationStatus, string> = {
      PENDING_VERIFICATION:
        "Your profile needs to be verified before you can perform this action.",
      UNDER_REVIEW:
        "Your verification is under review. Please wait for approval.",
      VERIFIED: "",
      REJECTED:
        "Your verification was rejected. Please resubmit your verification.",
    };

    return {
      isVerified: false,
      status: profile.verificationStatus,
      message: statusMessages[profile.verificationStatus],
    };
  }

  return {
    isVerified: true,
    status: ExpertVerificationStatus.VERIFIED,
  };
}

/**
 * Check verification by user ID (looks up consultant profile)
 * @param userId - The user ID
 * @returns Object with isVerified status and verification details
 */
export async function checkConsultantVerificationByUserId(
  userId: string,
): Promise<{
  isVerified: boolean;
  status: ExpertVerificationStatus | null;
  expertProfileId?: string;
  message?: string;
}> {
  const profile = await prisma.expertProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      verificationStatus: true,
      isVerified: true,
    },
  });

  if (!profile) {
    return {
      isVerified: false,
      status: null,
      message: "Consultant profile not found",
    };
  }

  const result = await checkConsultantVerification(profile.id);
  return {
    ...result,
    expertProfileId: profile.id,
  };
}
