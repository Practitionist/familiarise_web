import { planTypeWord } from "@/lib/labels/plan-labels";
import { z } from "zod";
import { AppointmentsType, PaymentGateway } from "@prisma/client";
import { slotStartRefusal } from "@/lib/payments/utils/slot-validation";
import { GST_STATE_OPTIONS } from "@/lib/compliance/state-codes";
import { idSchema } from "@/schemas/common/id";

/**
 * The 2-digit GST state codes that actually exist, derived from the same map
 * the checkout picker renders. `.length(2)` alone let "00" or "99" through, and
 * `numericStateCode` passes any two digits straight to `placeOfSupply` — so an
 * invalid code reached a statutory document as a real-looking state and the
 * register filed it under a state that does not exist, without even a warning.
 */
const GST_STATE_CODES: ReadonlySet<string> = new Set(
  GST_STATE_OPTIONS.map((option) => option.code),
);

/** Said whether or not the platform is GST-registered, so it never promises an invoice that is not minted. */
export const BUYER_STATE_REQUIRED_MESSAGE =
  "Select your billing state. It is needed for your invoice or receipt.";

export const consumerStateCodeSchema = z
  .string({
    error: (issue) =>
      issue.input === undefined ? BUYER_STATE_REQUIRED_MESSAGE : undefined,
  })
  .length(2)
  .refine((code) => GST_STATE_CODES.has(code), {
    message: "Not a valid GST state code",
  });

/**
 * A domestic, buyer-paid checkout must declare the buyer's state: CGST Rule
 * 46(f) proviso requires it on every invoice for a service supplied online.
 */
export const consumerBuyerStateSchema = z.object({
  consumerStateCode: consumerStateCodeSchema,
});

// Base schemas for individual components
export const appointmentTypeSchema = z.enum([
  "CONSULTATION",
  "MENTORSHIP",
  "WEBINAR",
  "CLASS",
  "TRIAL",
]);

// The checkout-selectable subset of PaymentGateway; unimplemented labels never validate here.
export const paymentGatewaySchema = z.enum([PaymentGateway.RAZORPAY]);

export type SupportedCheckoutGateway = z.infer<typeof paymentGatewaySchema>;

// Search params validation (URL query parameters)
export const searchParamsSchema = z.object({
  availabilityWindowWeeklyId: z.string().optional(),
  availabilityWindowCustomId: z.string().optional(),
  startsAt: z.string().datetime().optional(),
  endsAt: z.string().datetime().optional(),
  discountCode: z.string().optional(),
  eventId: z.string().optional(),
  notes: z.string().optional(),
});

// Consultation-specific validation
export const consultationSearchParamsSchema = searchParamsSchema
  .extend({
    startsAt: z.string().datetime(),
    endsAt: z.string().datetime(),
  })
  .refine(
    (data) =>
      (data.availabilityWindowWeeklyId && !data.availabilityWindowCustomId) ||
      (!data.availabilityWindowWeeklyId && data.availabilityWindowCustomId),
    {
      message:
        "Exactly one of availabilityWindowWeeklyId or availabilityWindowCustomId must be provided",
      path: ["availabilityWindowWeeklyId"],
    },
  )
  .refine((data) => new Date(data.startsAt) < new Date(data.endsAt), {
    message: "Start time must be before end time",
    path: ["startsAt"],
  });

// Subscription-specific validation
export const mentorshipSearchParamsSchema = searchParamsSchema.extend({
  schedulingPeriodStartsAt: z.string().datetime().optional(),
  schedulingPeriodEndsAt: z.string().datetime().optional(),
  renewsMentorshipId: z.string().optional(),
});

// Webinar-specific validation
export const webinarSearchParamsSchema = searchParamsSchema.extend({
  eventId: z.string(),
});

// Class-specific validation
export const classSearchParamsSchema = searchParamsSchema.extend({
  eventId: z.string(),
});

/** No class has this many sessions; bounds the list a class checkout names. */
const MAX_CLASS_SESSIONS_SHOWN = 1000;

/** Class session numbers, each once, in ascending order. */
const classSessionsShownSchema = z
  .array(z.number().int().positive().max(MAX_CLASS_SESSIONS_SHOWN))
  .min(1)
  .max(MAX_CLASS_SESSIONS_SHOWN)
  .refine(
    (numbers) => numbers.every((n, i) => i === 0 || n > numbers[i - 1]),
    "List each class session number once, in ascending order",
  );

/** The terms of a mentorship as its checkout page shows them, in the offering's own fields. */
const planTermsShownSchema = z.object({
  sessionsPerWeek: z.number().int().positive(),
  sessionDurationInHours: z.number().positive(),
  durationInMonths: z.number().int().positive(),
  durationInWeeks: z.number().int().positive().nullable(),
});

// Main checkout schema (for API requests)
export const checkoutSchema = z
  .object({
    appointmentType: appointmentTypeSchema,
    planId: idSchema,
    eventId: idSchema.optional(),
    startsAt: z.string().datetime().optional(),
    endsAt: z.string().datetime().optional(),
    availabilityWindowWeeklyId: idSchema.optional(),
    availabilityWindowCustomId: idSchema.optional(),
    schedulingPeriodStartsAt: z.string().datetime().optional(),
    schedulingPeriodEndsAt: z.string().datetime().optional(),
    discountCode: z.string().optional(),
    // #828 — one key per logical checkout attempt; the server replays the
    // original response for a duplicate instead of minting a second order.
    clientIdempotencyKey: z.string().min(8).max(128).optional(),
    paymentGateway: paymentGatewaySchema.default(PaymentGateway.RAZORPAY), // The only gateway; any other value is refused
    // #1437 — this note is forwarded verbatim into the Razorpay order's
    // `notes` payload, where a value may not exceed 256 characters. Over that
    // the gateway refuses to create the order and the buyer simply cannot pay,
    // so bound it here with a message they can act on. The metadata builder
    // truncates as a second line of defence; the full note is still persisted
    // on the Payment and Appointment rows.
    notes: z
      .string()
      .max(256, "Booking notes must be 256 characters or fewer")
      .optional(),
    // The buyer's GST state (2-digit numeric). Optional here because an org-funded
    // checkout and a free order with no credit need none; `handleCheckout` requires it otherwise.
    consumerStateCode: consumerStateCodeSchema.optional(),
    useReferralCredits: z.boolean().optional(), // Apply available referral credits
    // Enterprise: optional org context. When set, the payment is tagged with
    // organizationId and billing is routed per the BillingAccount's
    // fundingSource (Arch-4 model):
    //   PERSONAL  → normal gateway, payment tagged for reporting.
    //   WALLET    → wallet debit (lib/api/organizations/wallet.ts).
    //   LICENSE   → covered by an active LICENSED_SEAT ProgramAssignment.
    //   INVOICE   → deferred billing; line item lands on next invoice.
    //   PROJECT   → reserved for v2.
    organizationId: idSchema.optional(),
    // optional renewal link to an APPROVED or COMPLETED mentorship
    // for the same plan and learner.
    renewsMentorshipId: idSchema.optional(),
    // The total the page showed next to Pay; a higher fresh price is refused with the new total.
    shownTotalPaise: z.number().int().nonnegative().optional(),
    // The class session numbers the checkout page showed the buyer; the seat
    // is sold exactly these or the checkout is refused. Required for a class.
    classSessionsShown: classSessionsShownSchema.optional(),
    // The buyer confirmed this 1:1 over a class or webinar seat they hold at the same time.
    acceptSeatClash: z.boolean().optional(),
    // How many of a mentorship's first weeks' sessions the buyer accepted may get no time.
    acceptedUnplacedSessions: z.number().int().min(1).optional(),
    // Refused when the plan is not on these terms now; a client that sends none is sold the plan as it is.
    planTermsShown: planTermsShownSchema.optional(),
  })
  .superRefine((data, ctx) => {
    // === CONSULTATION validation ===
    if (data.appointmentType === "CONSULTATION") {
      // Require slot timing
      if (!data.startsAt || !data.endsAt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Consultation requires slot start and end times",
          path: ["startsAt"],
        });
      }

      // Require slot availability ID
      if (
        !data.availabilityWindowWeeklyId &&
        !data.availabilityWindowCustomId
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Consultation requires slot availability ID",
          path: ["availabilityWindowWeeklyId"],
        });
      }
    }

    // === MENTORSHIP validation ===
    if (data.appointmentType === "MENTORSHIP") {
      const hasSlotData = data.startsAt && data.endsAt;
      // #1766 — the server derives the window (first cycle) from the start;
      // `schedulingPeriodEndsAt` stays accepted for old clients and is ignored.
      // a renewal anchors its start to the prior mentorship's end.
      const hasSchedulingPeriod =
        !!data.schedulingPeriodStartsAt || !!data.renewsMentorshipId;

      // Require EITHER slot data OR a scheduling start / renewal source
      if (!hasSlotData && !hasSchedulingPeriod) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Mentorship requires either slot timing or a scheduling start",
          path: ["startsAt"],
        });
      }

      // If slot data provided, require availability ID
      if (
        hasSlotData &&
        !data.availabilityWindowWeeklyId &&
        !data.availabilityWindowCustomId
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Mentorship with slots requires slot availability ID",
          path: ["availabilityWindowWeeklyId"],
        });
      }
    }

    // === WEBINAR and CLASS validation ===
    if (["WEBINAR", "CLASS"].includes(data.appointmentType)) {
      if (!data.eventId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${planTypeWord(data.appointmentType)} requires event ID`,
          path: ["eventId"],
        });
      }
      // A seat takes its event's own time; a client-sent window is refused here.
      for (const field of ["startsAt", "endsAt"] as const) {
        if (data[field]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `A ${planTypeWord(data.appointmentType)} seat takes its event's own time, so ${field} must not be sent`,
            path: [field],
          });
        }
      }
    }

    // === CLASS validation ===
    if (data.appointmentType === "CLASS" && !data.classSessionsShown) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A class checkout names the sessions its page showed",
        path: ["classSessionsShown"],
      });
    }

    // === Cross-field validation ===

    // Ensure only one type of slot availability ID
    if (data.availabilityWindowWeeklyId && data.availabilityWindowCustomId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Cannot provide both weekly and custom slot availability IDs",
        path: ["availabilityWindowCustomId"],
      });
    }

    // Validate slot timing order if both provided
    if (data.startsAt && data.endsAt) {
      const startTime = new Date(data.startsAt);
      const endTime = new Date(data.endsAt);
      if (startTime >= endTime) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Start time must be before end time",
          path: ["endsAt"],
        });
      }
    }

    // The slot is on the 30-minute grid, past the booking lead time and, for
    // a 1:1, inside the booking horizon (shared with request-for-approval). A
    // plan's first session follows the plan-start rule instead.
    if (data.startsAt) {
      const slotStart = new Date(data.startsAt);
      const refusal = Number.isNaN(slotStart.getTime())
        ? null
        : slotStartRefusal(slotStart);
      if (
        refusal &&
        !(
          refusal.code === "SLOT_TOO_FAR" &&
          data.appointmentType === "MENTORSHIP"
        )
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: refusal.message,
          path: ["startsAt"],
          params: { code: refusal.code },
        });
      }
    }

    // Validate scheduling period order if both provided
    if (data.schedulingPeriodStartsAt && data.schedulingPeriodEndsAt) {
      const startDate = new Date(data.schedulingPeriodStartsAt);
      const endDate = new Date(data.schedulingPeriodEndsAt);
      if (startDate >= endDate) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Scheduling period start must be before end",
          path: ["schedulingPeriodEndsAt"],
        });
      }
    }
  });

// Payment intent metadata schema
export const paymentMetadataSchema = z
  .object({
    appointmentId: z.string(),
    appointmentType: z.string(),
  })
  .and(z.record(z.string(), z.string()));

// Response schemas
export const checkoutSuccessResponseSchema = z.object({
  success: z.literal(true),
  appointmentId: z.string().optional(), // Optional for production flow
  paymentIntentId: z.string().optional(),
  clientSecret: z.string().optional(),
  orderId: z.string().optional(),
  checkoutUrl: z.string().optional(),
  message: z.string().optional(),
  skipPayment: z.boolean().optional(),
  isMockPayment: z.boolean().optional(), // Mock payment flag
  isZeroAmountPayment: z.boolean().optional(), // Credits fully covered payment
  referralCreditsDropped: z.boolean().optional(), // Org funding refused the buyer's credits
  // Production flow fields
  paymentIntent: z
    .object({
      id: z.string(),
      client_secret: z.string().nullish(), // Can be Payment Intent secret, Checkout URL, or null for org billing modes
    })
    .optional(),
  amount: z.number().optional(),
  currency: z.string().optional(),
});

export const checkoutErrorResponseSchema = z.object({
  success: z.literal(false),
  error: z.string(),
  errorType: z.string().optional(),
  details: z.any().optional(),
});

export const checkoutResponseSchema = z.union([
  checkoutSuccessResponseSchema,
  checkoutErrorResponseSchema,
]);

/** The 409 body of a checkout whose discount code no longer gives the quoted total. */
export const discountPriceChangedSchema = z.object({
  code: z.literal("DISCOUNT_PRICE_CHANGED"),
  /** What the order costs now, in paise. */
  newTotalPaise: z.number().int().nonnegative(),
  /** What the buyer last saw, in paise. */
  previousTotalPaise: z.number().int().nonnegative().optional(),
  currency: z.string().min(1),
  /** True when the code can no longer be used, so the new total carries no code. */
  discountRemoved: z.boolean(),
  /** True when the buyer's total is the one the page showed; only the discount behind it moved. */
  totalUnchanged: z.boolean(),
});
export type DiscountPriceChanged = z.infer<typeof discountPriceChangedSchema>;

// Type exports for use in components
export type CheckoutInput = z.infer<typeof checkoutSchema>;
/** A checkout being paid for: the client names its attempt, so a retry never mints a second order. */
export type CheckoutRequest = CheckoutInput & { clientIdempotencyKey: string };
export type SearchParams = z.infer<typeof searchParamsSchema>;
export type ConsultationSearchParams = z.infer<
  typeof consultationSearchParamsSchema
>;
export type MentorshipSearchParams = z.infer<
  typeof mentorshipSearchParamsSchema
>;
export type WebinarSearchParams = z.infer<typeof webinarSearchParamsSchema>;

// Utility functions for validation
export const validateSearchParamsForAppointmentType = (
  appointmentType: AppointmentsType,
  searchParams: Record<string, string | undefined>,
) => {
  switch (appointmentType) {
    case "CONSULTATION":
      return consultationSearchParamsSchema.safeParse(searchParams);
    case "MENTORSHIP":
      return mentorshipSearchParamsSchema.safeParse(searchParams);
    case "WEBINAR":
      return webinarSearchParamsSchema.safeParse(searchParams);
    case "CLASS":
      return classSearchParamsSchema.safeParse(searchParams);
    default:
      return {
        success: false,
        error: { issues: [{ message: "Invalid appointment type" }] },
      };
  }
};

export const createCheckoutData = (params: {
  appointmentType: CheckoutInput["appointmentType"];
  planId: string;
  paymentGateway: SupportedCheckoutGateway;
  eventId?: string;
  startsAt?: string;
  endsAt?: string;
  availabilityWindowWeeklyId?: string;
  availabilityWindowCustomId?: string;
  schedulingPeriodStartsAt?: string;
  schedulingPeriodEndsAt?: string;
  discountCode?: string;
  notes?: string;
  useReferralCredits?: boolean;
  organizationId?: string;
  consumerStateCode?: string;
  renewsMentorshipId?: string;
  shownTotalPaise?: number;
  classSessionsShown?: number[];
  acceptSeatClash?: boolean;
  acceptedUnplacedSessions?: number;
  planTermsShown?: z.infer<typeof planTermsShownSchema>;
}): CheckoutInput => {
  return {
    appointmentType: params.appointmentType,
    planId: params.planId,
    paymentGateway: params.paymentGateway,
    eventId: params.eventId,
    startsAt: params.startsAt,
    endsAt: params.endsAt,
    availabilityWindowWeeklyId: params.availabilityWindowWeeklyId,
    availabilityWindowCustomId: params.availabilityWindowCustomId,
    schedulingPeriodStartsAt: params.schedulingPeriodStartsAt,
    schedulingPeriodEndsAt: params.schedulingPeriodEndsAt,
    discountCode: params.discountCode,
    notes: params.notes,
    useReferralCredits: params.useReferralCredits,
    organizationId: params.organizationId,
    consumerStateCode: params.consumerStateCode,
    renewsMentorshipId: params.renewsMentorshipId,
    shownTotalPaise: params.shownTotalPaise,
    classSessionsShown: params.classSessionsShown,
    acceptSeatClash: params.acceptSeatClash,
    acceptedUnplacedSessions: params.acceptedUnplacedSessions,
    planTermsShown: params.planTermsShown,
  };
};
