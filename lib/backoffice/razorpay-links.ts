/**
 * Links into the Razorpay dashboard, where an operator reads what the gateway
 * holds. Null for an id that is not Razorpay's, so no link is drawn for a
 * payment that never reached the gateway.
 */

const DASHBOARD = "https://dashboard.razorpay.com/app";

const GATEWAY_ID = /^[a-z]+_\w+$/;

function dashboardUrl(
  section: string,
  prefix: string,
  id: string | null | undefined,
): string | null {
  if (!id?.startsWith(prefix) || !GATEWAY_ID.test(id)) return null;
  return `${DASHBOARD}/${section}/${id}`;
}

/** The payment's page, from its `pay_…` id. */
export const razorpayPaymentUrl = (paymentId: string | null | undefined) =>
  dashboardUrl("payments", "pay_", paymentId);

/** The dispute's page, from its `disp_…` id. */
export const razorpayDisputeUrl = (disputeId: string | null | undefined) =>
  dashboardUrl("disputes", "disp_", disputeId);

/** RazorpayX, where payouts are looked up by our payout id as their reference. */
export const RAZORPAYX_URL = "https://x.razorpay.com/payouts";
