/**
 * Whether every refund on a payment says what it paid for: its key names the
 * obligation, or its record (`settledOwed`, `paysTopUps`, `paysSession`) accounts for all of it.
 */
import {
  ADMIN_EVENT_REFUND_KEY_PREFIX,
  CLASS_END_REFUND_KEY_PREFIX,
  DISPUTE_LOST_KEY_PREFIX,
  SEAT_SHARE_REFUND_KEY_PREFIX,
} from "@/lib/booking/class-series";
import { INCIDENT_REFUND_KEY_PREFIX } from "@/lib/booking/incident-keys";
import { handRecordedPaise } from "./top-up-record";
import {
  FAILED_REFUND_KEY_PREFIX,
  owedKeyBase,
  restoredOwedKeyOwner,
} from "./owed-refund-failure";

/** Ops items for a released seat whose refund waits for a person, keyed `<prefix><payment>`. */
export const SEAT_SHARE_UNRECORDED_PREFIX = "seat-share-unrecorded:";

/** Ops items for a class-end refund left to a person for the same reason, keyed `<prefix><classId>:pay:<payment>`: class end releases no seat. */
export const CLASS_END_UNRECORDED_PREFIX = "class-end-unrecorded:";

/** Ops items for one session of a cancelled class the expert missed, whose share a person decides, keyed `<prefix><occurrence>:pay:<payment>`. */
export const MISSED_SESSION_UNDECIDED_PREFIX = "missed-session-undecided:";

/** Ops items for a credit payment whose undelivered share a person returns in part, keyed `<prefix><payment>`. */
export const PARTIAL_CREDIT_PREFIX = "partial-credit:";

/** Statuses in which an operator may answer that a plan's credit item owes nothing. */
export const ENDED_PLAN_STATUSES: ReadonlySet<string> = new Set([
  "CANCELLED",
  "COMPLETED",
]);

/** The ops answer that a queued partial credit return owes nothing, keyed `<prefix><payment>`. */
export const PARTIAL_CREDIT_CLOSED_PREFIX = "partial-credit-closed:";

/** A person's "nothing owed" on a seat's or a class end's row, keyed `<prefix><row event id>`: a later park writes a new row, which is open again. */
export const UNRECORDED_SHARE_CLOSED_PREFIX = "unrecorded-share-closed:";

/**
 * Keys of every door that stamps or sends a released class or webinar seat's
 * refund: the learner's leave and the organiser's removal, the class exit, a
 * ban, a lapsed conduct removal, a whole-event cancel, the admin event refund,
 * class end, a lost dispute, and a person's refund from the row that parked it.
 */
export const SEAT_RELEASE_KEY_PREFIXES = [
  "seat-leave:",
  "seat-exit:",
  "moderation:",
  "conduct-removal:",
  "event-cancel:",
  ADMIN_EVENT_REFUND_KEY_PREFIX,
  CLASS_END_REFUND_KEY_PREFIX,
  DISPUTE_LOST_KEY_PREFIX,
  SEAT_SHARE_REFUND_KEY_PREFIX,
] as const;

/** Keys of the other doors that end a whole booking: a cancel, a plan's end, a declined, expired or parked request. */
const BOOKING_END_KEY_PREFIXES = [
  "cancel:",
  "plan-end:",
  "rejection:",
  "pending-consultation:",
  "pending-mentorship:",
  "approved-unallocated:",
  "parked-consultation:",
  "trial-cancel:",
] as const;

const SUPPORT_REMEDY_KEY_PREFIX = "case-recommendation:";

/** Refund keys that name the obligation they pay; a plain operator refund (`ops:`, `admin-refund:`) and a gateway refund (no key) name none. */
export const KNOWN_OBLIGATION_KEY_PREFIXES = [
  // One session of this payment, or a platform incident's remedy.
  "occ:",
  INCIDENT_REFUND_KEY_PREFIX,
  // A door that released the seat or cancelled the booking.
  ...SEAT_RELEASE_KEY_PREFIXES,
  ...BOOKING_END_KEY_PREFIXES,
  "goodwill-owed:",
  // A refund that failed for good, owed again.
  FAILED_REFUND_KEY_PREFIX,
  // A support remedy: separate money by rule.
  SUPPORT_REMEDY_KEY_PREFIX,
  // The capture and no-show doors, each priced by its own rule.
  "capture-unseated:",
  "late-capture:",
  "orphan-auto:",
  "expert-absent:",
  "expert-no-show:",
  // An operator's return of session credits.
  "ops:credits:",
] as const;

/** Whether a refund or marker key is a seat-release door's own, its `:restored:` forms included. */
export function namesSeatRelease(dedupeKey: string): boolean {
  const key = owedKeyBase(dedupeKey);
  return SEAT_RELEASE_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Whether a refund under this key ended the seat or the booking, so it was counted from everything that had gone back by then. */
export const closesBooking = (dedupeKey: string): boolean =>
  namesSeatRelease(dedupeKey) ||
  BOOKING_END_KEY_PREFIXES.some((prefix) =>
    owedKeyBase(dedupeKey).startsWith(prefix),
  );

/**
 * Whether an owed stamp carries a seat-release door's obligation for a refund
 * coming back from FAILED: any release stamp but that refund's own give-back,
 * which its late success takes off.
 */
export function isSeatReleaseStamp(
  owedKey: string,
  revivingRefundId: string,
): boolean {
  return (
    restoredOwedKeyOwner(owedKey) !== revivingRefundId &&
    namesSeatRelease(owedKey)
  );
}

/** Whether a refund key names a known obligation, its `:restored:` form included. */
export function namesKnownObligation(dedupeKey: string | null): boolean {
  if (!dedupeKey) return false;
  const key = dedupeKey.split(":restored:")[0];
  return KNOWN_OBLIGATION_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Whether a refund under this key pays that obligation alone; a support remedy settles what the payment owes first. */
export const paysOnlyItsKey = (dedupeKey: string): boolean =>
  namesKnownObligation(dedupeKey) &&
  !dedupeKey.startsWith(SUPPORT_REMEDY_KEY_PREFIX);

export type PaymentRefund = {
  dedupeKey: string | null;
  amountPaise: number | bigint;
  metadata: unknown;
};

/** Whether a refund's whole amount is accounted for: by its key, or by what its record says it settled and paid. */
export function purposeRecorded(refund: PaymentRefund): boolean {
  if (namesKnownObligation(refund.dedupeKey)) return true;
  return handRecordedPaise(refund.metadata) >= Number(refund.amountPaise);
}
