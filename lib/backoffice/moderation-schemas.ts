/**
 * The moderation queue's response bodies as Zod schemas, shared by the routes
 * that build them and the Moderation screens, which parse every body so a
 * malformed 200 shows the error state. Client-safe: no Prisma client, only its enums.
 */

import {
  ModerationActionType,
  ModerationReportStatus,
  ModerationReportType,
  ReviewActor,
  PlatformRole,
} from "@prisma/client";
import { z } from "zod";

import { LinkedReportCaseSchema } from "@/schemas/moderation";

const instant = z
  .union([z.string(), z.date()])
  .transform((v) => (typeof v === "string" ? v : v.toISOString()));
const optionalInstant = instant.nullable();

const stepStatus = z.enum(["ok", "failed", "skipped", "gave_up"]);
export type ModerationStepStatus = z.infer<typeof stepStatus>;

/** The persisted outcome of an action's side-effects (`lib/moderation/side-effects.ts`). */
export const moderationSideEffectsSchema = z
  .object({
    sessionsRevoked: z.number().optional(),
    earningsHeld: z.number().optional(),
    profilesUnverified: z.number().optional(),
    payLinksClosed: z.number().optional(),
    requestsDeclined: z.number().optional(),
    trialHoldsReleased: z.number().optional(),
    seatsReleased: z.number().optional(),
    salesKept: z.number().optional(),
    unpaidSales: stepStatus.optional(),
    unpaidSalesAttempts: z.number().optional(),
    reviewRemoved: z.boolean().optional(),
    banExpires: z.string().nullable().optional(),
    cancellations: z
      .object({
        engagementsCancelled: z.number().optional(),
        refundsIssued: z.number().optional(),
      })
      .optional(),
    collaborationsRemoved: z
      .array(z.object({ planType: z.string(), planId: z.string() }))
      .optional(),
    collaboratorRevocation: stepStatus.optional(),
    stream: stepStatus.optional(),
    streamAttempts: z.number().optional(),
    notification: stepStatus.optional(),
    errors: z.array(z.string()).optional(),
  })
  .passthrough();
export type ModerationSideEffects = z.infer<typeof moderationSideEffectsSchema>;

/** A stored side-effect summary (a JSON column): read as the schema, or null when it is not one. */
const storedSideEffects = z
  .unknown()
  .optional()
  .transform((v): ModerationSideEffects | null => {
    const parsed = moderationSideEffectsSchema.safeParse(v);
    return parsed.success ? parsed.data : null;
  });

const latestActionSchema = z.object({
  id: z.string(),
  actionType: z.nativeEnum(ModerationActionType),
  createdAt: instant,
  sideEffects: storedSideEffects,
  notes: z.string().nullable(),
  takenBy: z.object({ name: z.string().nullable() }).nullable(),
});
export type ModerationLatestAction = z.infer<typeof latestActionSchema>;

const reviewSubjectSchema = z.object({
  id: z.string(),
  rating: z.number(),
  reviewDescription: z.string().nullable(),
  appointmentId: z.string().nullable(),
  expertProfile: z.object({
    user: z.object({ name: z.string().nullable() }),
  }),
});

const reportPersonSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string(),
  image: z.string().nullable(),
  role: z.nativeEnum(PlatformRole),
});

/** What a report is, wherever it is read: the list and the report's own page. */
const reportCoreShape = {
  id: z.string(),
  type: z.nativeEnum(ModerationReportType),
  status: z.nativeEnum(ModerationReportStatus),
  reason: z.string(),
  description: z.string().nullable(),
  contentText: z.string().nullable(),
  contentUrl: z.string().nullable(),
  streamMessageId: z.string().nullable(),
  streamChannelCid: z.string().nullable(),
  reportCount: z.number(),
  reportedBy: reportPersonSchema,
  targetUser: reportPersonSchema.extend({
    banned: z.boolean().nullable(),
    banExpires: optionalInstant,
  }),
  reviewId: z.string().nullable(),
  supportCase: LinkedReportCaseSchema.nullable(),
  createdAt: instant,
  resolvedAt: optionalInstant,
};

/** One report as `GET /api/staff/moderation/reports` lists it. */
export const moderationReportItemSchema = z.object({
  ...reportCoreShape,
  review: reviewSubjectSchema.nullable(),
  contextSignals: z
    .object({
      hasRefund: z.boolean(),
      hasOpenTicket: z.boolean(),
      hasDispute: z.boolean(),
    })
    .nullable(),
  organizationId: z.string().nullable(),
  assignedToId: z.string().nullable(),
  actionCount: z.number(),
  latestAction: latestActionSchema.nullable(),
});
export type ModerationReport = z.infer<typeof moderationReportItemSchema>;

const pageMeta = z.object({
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

const capabilitiesSchema = z.object({ canModerateUsers: z.boolean() });

export const moderationReportsPageSchema = z.object({
  reports: z.array(moderationReportItemSchema),
  counts: z.object({
    total: z.number(),
    pending: z.number(),
    underReview: z.number(),
    dismissed: z.number(),
    actionTaken: z.number(),
    escalated: z.number(),
  }),
  capabilities: capabilitiesSchema,
  pagination: pageMeta,
});
export type ModerationReportsPage = z.infer<typeof moderationReportsPageSchema>;
/** What the route builds: instants may still be Dates. */
export type ModerationReportsPageInput = z.input<
  typeof moderationReportsPageSchema
>;

const reviewActionSchema = z.object({
  actionType: z.nativeEnum(ModerationActionType),
  notes: z.string().nullable(),
  createdAt: instant,
  takenBy: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
});

/**
 * The reported review on its report's page. The reviewer's name is sent to
 * staff even when the review is anonymous to the public; the screen says so.
 */
const reportedReviewSchema = reviewSubjectSchema.extend({
  createdAt: instant,
  deletedAt: optionalInstant,
  removedBy: z.nativeEnum(ReviewActor).nullable(),
  isAnonymous: z.boolean(),
  replyBody: z.string().nullable(),
  replyDeletedAt: optionalInstant,
  replyRemovedBy: z.nativeEnum(ReviewActor).nullable(),
  editedAt: optionalInstant,
  learnerProfile: z.object({
    id: z.string(),
    user: z.object({ name: z.string().nullable() }),
  }),
  /** Actions taken on the review itself, newest first. */
  moderationActions: z.array(reviewActionSchema),
});
export type ReportedReview = z.infer<typeof reportedReviewSchema>;

/** `GET /api/staff/moderation/reports/[reportId]`: the report, its history and its context. */
export const moderationReportDetailSchema = z.object({
  report: z.object({
    ...reportCoreShape,
    review: reportedReviewSchema.nullable(),
    actions: z.array(
      z.object({
        id: z.string(),
        actionType: z.nativeEnum(ModerationActionType),
        notes: z.string().nullable(),
        createdAt: instant,
        sideEffects: storedSideEffects,
        // A departed staff account leaves this null, not the row.
        takenBy: z
          .object({
            id: z.string(),
            name: z.string().nullable(),
            email: z.string(),
          })
          .nullable(),
      }),
    ),
    bookingContext: z
      .object({
        appointmentId: z.string(),
        appointmentStatus: z.string(),
        refundCount: z.number(),
        latestRefundStatus: z.string().nullable(),
        hasDispute: z.boolean(),
        openSupportCount: z.number(),
        signals: z.array(z.string()),
      })
      .nullable(),
    exclusionDropsBelowGate: z.boolean(),
    /** A review report's reporter against the reviewed expert; null on other reports. */
    reporterRelation: z
      .enum(["REVIEWED_EXPERT", "CO_PRESENTER", "ORG_MEMBER", "OTHER"])
      .nullable()
      .default(null),
  }),
  capabilities: capabilitiesSchema,
});
export type ModerationReportDetail = z.infer<
  typeof moderationReportDetailSchema
>["report"];
/** What the route builds: instants may still be Dates. */
export type ModerationReportDetailInput = z.input<
  typeof moderationReportDetailSchema
>;
export type ModerationReportAction = ModerationReportDetail["actions"][number];
