import type {
  BookingMode,
  ExpertVerificationStatus,
  OrgPlanVisibility,
  ScheduledEventStatus,
} from "@prisma/client";
import { MARKETPLACE_VISIBILITY } from "@/lib/api/plans/visibility";
import { Refusal } from "@/lib/errors/refusal";
import type { NoFreeTime, PlanRoom } from "@/schemas/plan-feasibility";

/**
 * #1775 / #1780 — the booking-money refusals this train adds. Each is a state
 * the caller can act on, never a fault, so each carries its own code and a
 * 409 (or 400) and is registered in BUSINESS_ERROR_CODES for the toast map.
 */
export type BookingRuleCode =
  | "MENTORSHIP_UNPAID"
  | "TRIAL_UNPAID"
  | "PAYMENT_LINK_FAILED"
  | "PAYMENT_ALREADY_EXISTS"
  | "ALREADY_PAID"
  | "REFUND_WINDOW_CLOSED"
  | "SESSION_NOT_CANCELLABLE"
  | "MAKEUP_WINDOW_LAPSED"
  | "MAKEUP_EXISTS"
  | "MAKEUP_NOT_SKIPPABLE"
  | "CLASS_END_NOT_ALLOWED"
  | "CLASS_END_QUOTE_CHANGED"
  | "EVENT_TIME_INVALID"
  | "EXIT_NOT_AVAILABLE"
  | "EXIT_WAITS_FOR_VERDICT"
  | "MAKEUP_SKIP_WAITS_FOR_VERDICT"
  | "BACKUP_INTEREST_CAP"
  | "BACKUP_WINDOW_PAST"
  | "ENROLMENT_CLOSED"
  | "CLASS_NOT_SCHEDULED"
  | "SEAT_SESSIONS_UNKNOWN"
  | "WEBINAR_STARTED"
  | "CLASS_PRICE_CHANGED"
  | "PLAN_NOT_PUBLISHED"
  | "PLAN_ARCHIVED"
  | "SCHEDULE_CONFLICT"
  | "SEAT_CLASH_UNCONFIRMED"
  | "ROOM_UNCONFIRMED"
  | "PLAN_START_MOVED"
  | "EXPERT_NO_FREE_TIME"
  | "PLAN_TERMS_CHANGED"
  | "WINDOW_DURATION_MISMATCH"
  | "SEAT_REBUY_UNSUPPORTED"
  | "NOT_ACCEPTING_BOOKINGS"
  | "REQUEST_APPROVAL_REQUIRED"
  | "PLAN_CLIENTS_FULL"
  | "EXPERT_NOT_VERIFIED"
  | "PROGRAM_CAP_EXHAUSTED"
  | "ORGANISATION_PAYMENT_FAILED"
  | "NOT_ACTIVE_ORG_EXPERT"
  | "ALREADY_REGISTERED"
  | "RETURN_WINDOW_CLOSED"
  | "RETURN_CAP_REACHED"
  | "RETURN_RESCHEDULE_OPEN"
  | "SESSION_NOT_RETURNABLE"
  | "SESSION_DROP_CAP_REACHED"
  | "SESSION_DROP_RESCHEDULE_OPEN"
  | "SESSION_DROP_STARTED"
  | "SESSION_DROP_STRIKE_UNCONFIRMED"
  | "SESSION_NOT_DROPPABLE"
  | "DISPUTE_ACTIVE"
  | "INCIDENT_REMEDY_NOT_FOUND"
  | "INCIDENT_REMEDY_CLOSED"
  | "INCIDENT_REMEDY_WRONG_KIND"
  | "INCIDENT_REBOOK_SLOT_UNAVAILABLE"
  | "INVALID_PLAN_START"
  | "CHECKOUT_IN_PROGRESS"
  | "TOO_CLOSE_TO_START"
  | "RETIME_NOT_ALLOWED"
  | "RETIME_TOO_SOON"
  | "MOVE_LIMIT_REACHED"
  | "COHOST_OUTSIDE_HOURS"
  | "HOST_OUTSIDE_HOURS"
  | "MOVED_SHARE_UNAVAILABLE"
  | "MOVED_SHARE_CHANGED"
  | "CLASS_DATES_FULL"
  | "CLASS_DATES_NOT_ALLOWED"
  | "EXTRA_SESSION_NOT_ALLOWED"
  | "EXTRA_SESSIONS_USED_UP"
  | "USE_RESCHEDULE_RESPOND"
  | "REQUEST_TOO_SOON"
  | "ACCOUNT_CLOSING"
  | "REQUEST_NOT_OFFERED"
  | "USE_CANCEL_ENDPOINT"
  | "USE_TIMINGS"
  | "PLACE_RELEASED_SESSIONS"
  | "PAYMENT_BUSY"
  | "EVENT_NOT_FOUND"
  | "EVENT_CLOSED"
  | "EVENT_STARTED"
  | "EVENT_NOT_FULL"
  | "WAITLIST_DISABLED"
  | "WAITLIST_FULL"
  | "EVENT_WAITLIST_CAP"
  | "REMOVAL_NOT_ALLOWED"
  | "REMOVAL_ALREADY_LIFTED"
  | "REMOVAL_CONFLICT"
  | "EVENT_BUSY"
  | "LIFT_NOT_ALLOWED";

export class BookingRuleError extends Error {
  constructor(
    readonly code: BookingRuleCode,
    message: string,
    readonly httpStatus = 409,
  ) {
    super(message);
    this.name = "BookingRuleError";
  }
}

/** A plan sale refused until the buyer accepts how many sessions have no open time; it carries the count. */
export class RoomUnconfirmedError extends BookingRuleError {
  constructor(
    readonly room: PlanRoom,
    message: string,
  ) {
    super("ROOM_UNCONFIRMED", message);
  }
}

/** A plan sale refused because the expert has no free time on any start in reach. */
export class NoFreeTimeError extends BookingRuleError {
  constructor(
    readonly mentorshipPlanId: string,
    readonly reach: NoFreeTime,
    message: string,
  ) {
    super("EXPERT_NO_FREE_TIME", message);
  }
}

/** A plan sale refused because its first week has no free time; it carries the start the plan gets instead. */
export class PlanStartMovedError extends BookingRuleError {
  constructor(
    readonly nextStartsAt: string,
    /** The expert's zone, whose calendar day the start is. */
    readonly zone: string,
    message: string,
    /** The start is later because the plan it renews ends later, not because the expert is full. */
    readonly afterRenewedPlan = false,
  ) {
    super("PLAN_START_MOVED", message);
  }
}

/** A sponsor's programme has no room for a mentorship session its expert set. Names the place, for the sponsor's notice. */
export class SponsorLimitError extends BookingRuleError {
  constructor(
    message: string,
    readonly programAssignmentId: string,
    /** False when only the price of one session is over the programme's cap. */
    readonly limitUsedUp: boolean,
  ) {
    super("PROGRAM_CAP_EXHAUSTED", message, 402);
    this.name = "SponsorLimitError";
  }
}

/** A direct 1:1 checkout refused because the expert reviews requests first. */
export const REQUEST_APPROVAL_REQUIRED_MESSAGE =
  "This expert reviews requests before you pay. Send a request for this time instead. You have not been charged.";

const NOT_ACCEPTING_BOOKINGS_MESSAGE =
  "This expert is not taking new 1:1 bookings right now. Pick another expert, or try again later.";

/**
 * The expert's two switches a direct checkout obeys: a pause stops 1:1s and plans, review-first
 * stops 1:1s. Pricing, the in-lock re-read and the commit all ask this, so a flip refuses alike.
 */
export function assertExpertTakesDirectCheckout(
  appointmentType: string,
  profile: { isAcceptingRequests: boolean; bookingMode: BookingMode } | null,
): void {
  const oneToOne =
    appointmentType === "CONSULTATION" || appointmentType === "MENTORSHIP";
  if (oneToOne && profile?.isAcceptingRequests === false) {
    throw new BookingRuleError(
      "NOT_ACCEPTING_BOOKINGS",
      NOT_ACCEPTING_BOOKINGS_MESSAGE,
    );
  }
  if (
    appointmentType === "CONSULTATION" &&
    profile?.bookingMode === "REQUEST"
  ) {
    throw new BookingRuleError(
      "REQUEST_APPROVAL_REQUIRED",
      REQUEST_APPROVAL_REQUIRED_MESSAGE,
    );
  }
}

/**
 * An unverified expert takes no new booking or payment: checkout, its in-lock re-read, the
 * trial and request doors, and every pay-link mint ask this. Booked sessions are untouched.
 */
export function assertExpertVerified(
  profile: { verificationStatus: ExpertVerificationStatus } | null,
  label: string,
): void {
  if (profile && profile.verificationStatus !== "VERIFIED") {
    throw expertNotVerifiedError(label);
  }
}

/** The refusal every door answers for an expert who takes no new sale. */
export function expertNotVerifiedError(label: string): BookingRuleError {
  return new BookingRuleError(
    "EXPERT_NOT_VERIFIED",
    `${label} isn't available to book until the expert is verified.`,
  );
}

/** Refuses a seat on a webinar or class its host has not published, whatever its plan's own state. */
export function assertEventPublished(
  status: ScheduledEventStatus,
  label: string,
): void {
  if (status !== "DRAFT") return;
  throw new BookingRuleError(
    "PLAN_NOT_PUBLISHED",
    `${label} isn't available to book right now.`,
  );
}

/** The refusal for a plan withdrawn from sale, and for an organisation's plan nobody can host. */
export function planWithdrawnError(label: string): BookingRuleError {
  return new BookingRuleError(
    "PLAN_ARCHIVED",
    `${label} is no longer offered, so it can't be booked.`,
  );
}

/**
 * A new sale of a plan that is archived, or kept to an organisation the buyer is not booking
 * for, is refused. Checkout and the trial and request doors share it.
 */
export function assertPlanOnSale(
  plan: {
    archivedAt: Date | null;
    visibility: OrgPlanVisibility;
    organizationId: string | null;
  },
  label: string,
  buyerOrganizationId: string | null | undefined,
): void {
  if (plan.archivedAt) throw planWithdrawnError(label);
  // A plan whose org was cleared (onDelete: SetNull) sells to no sponsor.
  const sameOrg =
    !!plan.organizationId &&
    !!buyerOrganizationId &&
    plan.organizationId === buyerOrganizationId;
  if (!MARKETPLACE_VISIBILITY.includes(plan.visibility) && !sameOrg) {
    throw new Refusal({
      code: "PLAN_NOT_AVAILABLE_TO_ORG",
      httpStatus: 409,
      userMessage: `${label} is only available to members of the organisation that offers it.`,
      context: {
        visibility: plan.visibility,
        planOrganizationId: plan.organizationId,
        buyerOrganizationId: buyerOrganizationId ?? null,
      },
    });
  }
}

/** A mentorship approved without a successful payment: a plan is paid at purchase. */
export function mentorshipUnpaidError(): BookingRuleError {
  return new BookingRuleError(
    "MENTORSHIP_UNPAID",
    "This plan is paid at purchase — the request has no successful payment.",
  );
}

/** Another buyer holds this 1:1 window; codeless so the classifier still answers it by message. */
export class SlotTakenError extends Error {
  constructor() {
    super("Time slot is already booked");
    this.name = "SlotTakenError";
  }
}
