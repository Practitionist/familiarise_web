/**
 * Payment-related constants used across the application
 */

import { PaymentGateway } from "@prisma/client";

/** The longest wait for one new gateway order on any request: the host answers 504 after about 26 s of silence. */
export const GATEWAY_ORDER_MAX_MS = 6_000;

/** Time in hours before an approval payment link expires (#1703 D2: 48 → 24). */
export const APPROVAL_PAYMENT_EXPIRATION_HOURS = 24;

/** Time in milliseconds before an approval payment link expires */
export const APPROVAL_PAYMENT_EXPIRATION_MS =
  APPROVAL_PAYMENT_EXPIRATION_HOURS * 60 * 60 * 1000;

/** #1703 D2 — the one reminder fires when this much of the window is left. */
export const APPROVAL_PAYMENT_REMINDER_MS = APPROVAL_PAYMENT_EXPIRATION_MS / 2;

/** A direct checkout's PENDING window; the slot frees when it lapses. */
export const DIRECT_CHECKOUT_HOLD_MS = 30 * 60 * 1000;

/** A webinar/class seat's gateway window: the order's capture window and the payment sheet's timeout. */
export const SEAT_GATEWAY_TIMEOUT_MS = 12 * 60 * 1000;

/** A late UPI or netbanking capture that the gateway accepted inside its window still lands on a counted seat. */
export const SEAT_CAPTURE_GRACE_MS = 3 * 60 * 1000;

/** A seat's PENDING window (Payment.expiresAt): it counts until then and stops counting at once after. */
export const SEAT_CHECKOUT_HOLD_MS =
  SEAT_GATEWAY_TIMEOUT_MS + SEAT_CAPTURE_GRACE_MS;

/** What a seat's payment sheet is sized to: the hold less the capture grace. */
export function seatGatewayDeadline(holdExpiresAt: Date): Date {
  return new Date(holdExpiresAt.getTime() - SEAT_CAPTURE_GRACE_MS);
}

/** The gateway deadline every checkout answer hands the client: a seat's ends a grace before its hold. */
export function checkoutGatewayDeadline(
  expiresAt: Date,
  appointmentType: string | null | undefined,
): Date {
  return appointmentType === "WEBINAR" || appointmentType === "CLASS"
    ? seatGatewayDeadline(expiresAt)
    : expiresAt;
}

/** Minimum booking lead time in milliseconds (15 minutes) */
export const MINIMUM_BOOKING_LEAD_TIME_MS = 15 * 60 * 1000;

/** Minimum booking lead time in minutes */
export const MINIMUM_BOOKING_LEAD_TIME_MINUTES = 15;

/** `PaymentGateway` enum labels with no implementation; every money path refuses them. */
export const UNIMPLEMENTED_GATEWAYS = [
  PaymentGateway.STRIPE,
] as const satisfies readonly PaymentGateway[];

const UNIMPLEMENTED_GATEWAY_SET: ReadonlySet<PaymentGateway> = new Set(
  UNIMPLEMENTED_GATEWAYS,
);

export function isUnimplementedGateway(gateway: PaymentGateway): boolean {
  return UNIMPLEMENTED_GATEWAY_SET.has(gateway);
}
