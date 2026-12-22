import { z } from "zod";

export const PRIVACY_COMPLAINT_LIMITS = {
  subjectMin: 3,
  subjectMax: 200,
  descriptionMin: 10,
  descriptionMax: 5000,
} as const;

/** The body of `POST /api/compliance/grievances`, which the Settings › Account complaint form sends. */
export const PrivacyComplaintSchema = z.object({
  subject: z
    .string()
    .trim()
    .min(PRIVACY_COMPLAINT_LIMITS.subjectMin)
    .max(PRIVACY_COMPLAINT_LIMITS.subjectMax),
  description: z
    .string()
    .trim()
    .min(PRIVACY_COMPLAINT_LIMITS.descriptionMin)
    .max(PRIVACY_COMPLAINT_LIMITS.descriptionMax),
});
