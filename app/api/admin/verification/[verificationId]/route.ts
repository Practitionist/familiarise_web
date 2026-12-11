/**
 * PATCH /api/admin/verification/[verificationId]
 * Decide a request (approve, reject or ask for more): an audited door with a reason.
 */
export { reviewVerificationDoor as PATCH } from "@/lib/verification/review-route";
