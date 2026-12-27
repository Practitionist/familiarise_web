import { NextRequest } from "next/server";
import { isPrivileged, requireApiAuth } from "@/lib/auth-helpers";
import { recordVendorChange } from "@/lib/backoffice/shared-route-log";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";
import { remindPaymentResponse } from "@/lib/booking/remind-payment";

/**
 * POST /api/bookings/consultations/[consultationId]/remind (#1775)
 *
 * The expert re-sends the live pay link to a learner who has not paid
 * an approval yet. Once per 24 h per appointment: 200 `{ nextAllowedAt }`,
 * 429 `{ code: "REMIND_RATE_LIMITED", nextAllowedAt }`, 409
 * `NOT_AWAITING_PAYMENT` when there is no open pay order to remind about.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ consultationId: string }> },
) {
  const { consultationId } = await params;
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const rl = await applyRateLimit(eventMutationLimiter, auth.session.user.id);
  if (rl) return rl;
  const response = await remindPaymentResponse(consultationId, {
    userId: auth.session.user.id,
    expertProfileId: auth.session.user.expertProfileId,
    privileged: isPrivileged(auth.session.user.role),
  });
  if (response.ok) {
    await recordVendorChange(
      auth.session.user,
      {
        surface: "appointments.manage",
        action: "booking.payment-reminder",
        targetKind: "Consultation",
        targetId: consultationId,
      },
      { status: "SUCCEEDED" },
    );
  }
  return response;
}
