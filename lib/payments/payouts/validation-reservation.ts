import { randomBytes } from "node:crypto";

/**
 * A reverify holds `PayoutAccount.pendingValidationId` with a reservation while it asks the bank:
 * `rsv_`, the time it was taken in base 36, and a random part, 32 characters in all.
 */
const PREFIX = "rsv_";
const TIME_DIGITS = 9;

/** Longer than any reverify can run (one RazorpayX call times out at 30 seconds). */
export const RESERVATION_LEASE_MS = 120_000;

export function newValidationReservation(now: Date = new Date()): string {
  const time = now.getTime().toString(36).padStart(TIME_DIGITS, "0");
  return `${PREFIX}${time}_${randomBytes(9).toString("hex")}`;
}

/** True for a reservation, as opposed to a validation id the bank issued. */
export function isValidationReservation(id: string | null): id is string {
  return id?.startsWith(PREFIX) ?? false;
}

/** True while another reverify may still be asking the bank under this reservation. */
export function isLiveValidationReservation(
  id: string | null,
  now: Date = new Date(),
): boolean {
  if (!isValidationReservation(id)) return false;
  const takenAt = Number.parseInt(
    id.slice(PREFIX.length, PREFIX.length + TIME_DIGITS),
    36,
  );
  return now.getTime() - takenAt < RESERVATION_LEASE_MS;
}
