import { z } from "zod";
import { PRIVACY_COMPLAINT_LIMITS } from "./privacy-complaint";

export const STAFF_COMPLAINT_CHANNELS = ["PHONE", "EMAIL"] as const;

/**
 * The body of `POST /api/support/complaints`, without the ops door's `reason`:
 * a complaint staff took by phone or email, for an account or, for a grievance
 * only, a person without one (`staffComplaintRefusal`).
 */
export const StaffComplaintShape = {
  category: z.enum(["GRIEVANCE", "PRIVACY_COMPLAINT"]),
  channel: z.enum(STAFF_COMPLAINT_CHANNELS),
  complainant: z.union([
    z.object({ userId: z.string().trim().min(1).max(64) }).strict(),
    z
      .object({
        name: z.string().trim().min(1).max(200),
        email: z.string().trim().email().max(320),
      })
      .strict(),
  ]),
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
  clientIntakeId: z.string().trim().min(1).max(128),
};

export type StaffComplaint = z.infer<z.ZodObject<typeof StaffComplaintShape>>;

/** Why the door refuses a parsed complaint, or null: a privacy complaint is recorded on the complainant's account. */
export function staffComplaintRefusal(
  complaint: StaffComplaint,
): string | null {
  return complaint.category === "PRIVACY_COMPLAINT" &&
    !("userId" in complaint.complainant)
    ? "A privacy complaint is recorded on the complainant's account."
    : null;
}

/** What the record-a-complaint dialog sends: an account when one is chosen, otherwise the stated name and email. */
export function staffComplaintBody(form: {
  category: StaffComplaint["category"];
  channel: StaffComplaint["channel"];
  accountId: string | null;
  name: string;
  email: string;
  subject: string;
  description: string;
  reason: string;
  clientIntakeId: string;
}) {
  return {
    category: form.category,
    channel: form.channel,
    complainant: form.accountId
      ? { userId: form.accountId }
      : { name: form.name.trim(), email: form.email.trim() },
    subject: form.subject.trim(),
    description: form.description.trim(),
    reason: form.reason.trim(),
    clientIntakeId: form.clientIntakeId,
  };
}
