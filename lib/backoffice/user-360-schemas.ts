/**
 * User 360's bodies as Zod schemas, shared by the readers that build them and
 * the tabs that parse them. Client-safe: no Prisma client, only its enums.
 */

import { EXPERT_STRIKE_CAUSES } from "@/lib/booking/expert-reliability-rules";
import {
  AppointmentsType,
  CollaboratorStatus,
  ModerationReportStatus,
  ModerationReportType,
  ParticipantRole,
  ParticipantStatus,
  PaymentStatus,
  PayoutStatus,
  ProfileVerificationStatus,
  SupportCaseStatus,
  SupportPriority,
} from "@prisma/client";
import { z } from "zod";

/** The page's tabs, in order; Expert shows only for an account with an expert profile. */
export const USER_360_TABS = [
  "overview",
  "bookings",
  "payments",
  "cases",
  "reports",
  "expert",
] as const;
export type User360Tab = (typeof USER_360_TABS)[number];

/** What `GET /api/admin/users/<id>/sections/<section>` reads, each on selection. */
export const USER_360_SECTIONS = [
  "bookings",
  "payments",
  "cases",
  "reports",
  "expert",
  "errors",
] as const;
export type User360Section = (typeof USER_360_SECTIONS)[number];

/** How many rows a list tab shows before its "See all" link. */
export const USER_360_ROWS = 10;

const instant = z.string();

export const user360BookingsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      appointmentId: z.string(),
      title: z.string(),
      type: z.nativeEnum(AppointmentsType),
      role: z.nativeEnum(ParticipantRole),
      status: z.nativeEnum(ParticipantStatus),
      /** The booking's first session; null when it has none. */
      sessionAt: instant.nullable(),
      /** What this seat paid; null for a seat with no payment of its own. */
      amountPaise: z.number().int().nullable(),
      currency: z.string().nullable(),
    }),
  ),
});
export type User360Booking = z.infer<
  typeof user360BookingsSchema
>["rows"][number];

export const user360PaymentsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      amountPaise: z.number().int(),
      currency: z.string(),
      paymentStatus: z.nativeEnum(PaymentStatus),
      paymentGateway: z.string().nullable(),
      createdAt: instant,
    }),
  ),
});
export type User360Payment = z.infer<
  typeof user360PaymentsSchema
>["rows"][number];

export const user360CasesSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      referenceNumber: z.string().nullable(),
      title: z.string(),
      status: z.nativeEnum(SupportCaseStatus),
      priority: z.nativeEnum(SupportPriority),
      createdAt: instant,
    }),
  ),
});
export type User360Case = z.infer<typeof user360CasesSchema>["rows"][number];

export const user360ReportsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      type: z.nativeEnum(ModerationReportType),
      status: z.nativeEnum(ModerationReportStatus),
      reason: z.string(),
      createdAt: instant,
    }),
  ),
});
export type User360Report = z.infer<
  typeof user360ReportsSchema
>["rows"][number];

const expertPayoutSchema = z.object({
  id: z.string(),
  amountPaise: z.number().int(),
  currency: z.string(),
  status: z.nativeEnum(PayoutStatus),
  createdAt: instant,
  /** When the payout was sent; null until it is. */
  processedAt: instant.nullable(),
});

const expertVerificationSchema = z.object({
  id: z.string(),
  status: z.nativeEnum(ProfileVerificationStatus),
  submittedAt: instant,
  reviewedAt: instant.nullable(),
  documents: z.number().int().nonnegative(),
});

const expertPanSchema = z.object({
  state: z.enum(["VERIFIED", "PENDING", "NOT_PROVIDED"]),
  panLast4: z.string().nullable(),
  /** The name the expert stated is on the PAN; null when none is stated. */
  panHolderName: z.string().nullable(),
  /** The stamp of the PAN record shown, sent back with a decision; null without a record. */
  reviewVersion: z.string().nullable(),
  payoutHolderName: z.string().nullable(),
  namesMatch: z.boolean(),
});

const expertStrikesSchema = z.object({
  windowDays: z.number().int(),
  count: z.number().int(),
  /** The count at which operations review an expert. */
  reviewAt: z.number().int(),
  recent: z.array(
    z.object({
      at: instant,
      cause: z.enum(EXPERT_STRIKE_CAUSES),
      planTitle: z.string().nullable(),
      sessionAt: instant.nullable(),
    }),
  ),
});

const personSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
});

const expertCollaborationSchema = z.object({
  id: z.string(),
  planType: z.enum(["webinar", "class"]),
  planTitle: z.string(),
  /** The organisation that owns the plan; null on an expert's own plan. */
  organizationName: z.string().nullable(),
  roleLabel: z.string(),
  sharePercent: z.number(),
  status: z.nativeEnum(CollaboratorStatus),
  acceptedAt: instant.nullable(),
  endedAt: instant.nullable(),
  /** Null when the platform ended it, or it has not ended. */
  endedBy: personSchema.nullable(),
});

/** The Expert tab. A part whose read failed is null; the rest still render. */
export const user360ExpertSchema = z.object({
  expertProfileId: z.string(),
  earnings: z
    .object({
      /** Earned and not yet paid out: in its hold, held, ready or in a payout. */
      pendingPaise: z.number().int(),
      paidPaise: z.number().int(),
    })
    .nullable(),
  payouts: z.array(expertPayoutSchema).nullable(),
  verifications: z.array(expertVerificationSchema).nullable(),
  pan: expertPanSchema.nullable(),
  panFailed: z.boolean(),
  strikes: expertStrikesSchema.nullable(),
  collaborations: z.array(expertCollaborationSchema).nullable(),
});
export type User360Expert = z.infer<typeof user360ExpertSchema>;
export type User360ExpertPayout = z.infer<typeof expertPayoutSchema>;
export type User360Verification = z.infer<typeof expertVerificationSchema>;
export type User360Pan = z.infer<typeof expertPanSchema>;
export type User360Collaboration = z.infer<typeof expertCollaborationSchema>;

export const user360ErrorsSchema = z.object({
  /** False when error triage has no token, or the lookup failed. */
  configured: z.boolean(),
  issues: z.array(
    z.object({
      shortId: z.string(),
      title: z.string(),
      culprit: z.string().optional(),
      level: z.string().optional(),
      lastSeen: z.string().optional(),
      permalink: z.string(),
    }),
  ),
});
export type User360ErrorIssue = z.infer<
  typeof user360ErrorsSchema
>["issues"][number];

export const USER_360_SECTION_SCHEMAS = {
  bookings: user360BookingsSchema,
  payments: user360PaymentsSchema,
  cases: user360CasesSchema,
  reports: user360ReportsSchema,
  expert: user360ExpertSchema,
  errors: user360ErrorsSchema,
} satisfies Record<User360Section, z.ZodTypeAny>;
