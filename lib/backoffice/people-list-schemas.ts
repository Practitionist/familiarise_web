/**
 * The back-office people and comms lists' response bodies as Zod schemas,
 * shared by the routes that build them and the screens that parse them.
 * Client-safe: no Prisma client, only its enums.
 */

import {
  ExpertVerificationStatus,
  FundingSource,
  LeadSource,
  LeadStatus,
  NewsletterMailingListMemberSource,
  NewsletterMailingListMemberStatus,
  OrgStatus,
  PlatformFeedbackCategory,
  PlatformFeedbackStatus,
  ProfileVerificationStatus,
  PlatformRole,
} from "@prisma/client";
import { z } from "zod";

import {
  ACCOUNT_STATES,
  type AccountState,
} from "@/lib/backoffice/account-status";
import { ORG_NEEDS_ACTION_REASONS } from "@/lib/labels/backoffice-labels";

const pageMeta = z.object({
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
});

const verificationDocumentSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  originalName: z.string(),
  fileSize: z.number(),
  mimeType: z.string(),
  description: z.string().nullable(),
});

const verificationConsultantSchema = z.object({
  profileId: z.string(),
  userId: z.string(),
  name: z.string().nullable(),
  email: z.string(),
  image: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  bio: z.string().nullable(),
  domain: z.string(),
  subDomains: z.array(z.object({ id: z.string(), name: z.string() })),
  experience: z.number().nullable(),
  headline: z.string().nullable(),
  description: z.string().nullable(),
  isVerified: z.boolean(),
  verificationStatus: z.string(),
  workExperiences: z.array(
    z.object({
      id: z.string(),
      company: z.string(),
      title: z.string(),
      startDate: z.string(),
      endDate: z.string().nullable(),
      current: z.boolean(),
    }),
  ),
  education: z.array(
    z.object({
      id: z.string(),
      institution: z.string(),
      degree: z.string(),
      field: z.string(),
      startYear: z.number(),
      endYear: z.number().nullable(),
    }),
  ),
  certifications: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      issuer: z.string(),
      issueDate: z.string(),
    }),
  ),
});

/** One request in the expert verification queue; documents carry no stored URL. */
export const verificationItemSchema = z.object({
  id: z.string(),
  status: z.nativeEnum(ProfileVerificationStatus),
  submittedAt: z.string(),
  notes: z.string().nullable(),
  rejectionReason: z.string().nullable().optional(),
  feedbackDetails: z.string().nullable().optional(),
  consultant: verificationConsultantSchema,
  documents: z.array(verificationDocumentSchema),
  reviewedAt: z.string().nullable(),
  reviewedById: z.string().nullable(),
  reviewNotes: z.string().nullable(),
});
export type VerificationItem = z.infer<typeof verificationItemSchema>;

export const verificationQueuePageSchema = z.object({
  verifications: z.array(verificationItemSchema),
  pagination: pageMeta.extend({ hasMore: z.boolean() }),
});
export type VerificationQueuePage = z.infer<typeof verificationQueuePageSchema>;

const pendingSsoProviderSchema = z.object({
  providerId: z.string(),
  issuer: z.string(),
  domains: z.array(z.string()),
});
export type PendingSsoProvider = z.infer<typeof pendingSsoProviderSchema>;

export const organizationListItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  status: z.nativeEnum(OrgStatus),
  billingEmail: z.string().nullable(),
  createdAt: z.string(),
  billingAccount: z
    .object({
      id: z.string(),
      fundingSource: z.nativeEnum(FundingSource),
      currency: z.string(),
      /** Null when the account has never held a wallet balance. */
      walletBalancePaise: z.number().int().nullable(),
    })
    .nullable(),
  /** The longest-standing active owner; null when the organisation has none. */
  owner: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
    })
    .nullable(),
  /** When the organisation's latest booking was made; null when it has none. */
  lastBookingAt: z.string().nullable(),
  /** Also waiting on the Verification page. */
  awaitingVerification: z.boolean(),
  _count: z.object({ orgMemberships: z.number() }),
  /** Why the organisation waits on an operator; null outside the Needs action view. */
  needsAction: z
    .object({
      reasons: z.array(z.enum(ORG_NEEDS_ACTION_REASONS)),
      pendingSso: z.array(pendingSsoProviderSchema),
      overdueInvoices: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type OrganizationListItem = z.infer<typeof organizationListItemSchema>;
export type OrganizationListItemInput = z.input<
  typeof organizationListItemSchema
>;

export const organizationListPageSchema = z.object({
  data: z.array(organizationListItemSchema),
  pagination: z.object({
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    limit: z.number().int().positive(),
    pages: z.number().int().nonnegative(),
  }),
});
export type OrganizationListPage = z.infer<typeof organizationListPageSchema>;

export const mailingListMemberPageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      email: z.string(),
      name: z.string().nullable(),
      status: z.nativeEnum(NewsletterMailingListMemberStatus),
      source: z.nativeEnum(NewsletterMailingListMemberSource),
      tags: z.array(z.string()),
      confirmedAt: z.string().nullable(),
      unsubscribedAt: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  perPage: z.number().int().positive(),
  stats: z.object({
    PENDING: z.number(),
    SUBSCRIBED: z.number(),
    UNSUBSCRIBED: z.number(),
    BOUNCED: z.number(),
  } satisfies Record<NewsletterMailingListMemberStatus, z.ZodNumber>),
});
export type MailingListMemberPage = z.infer<typeof mailingListMemberPageSchema>;

/** `POST /api/admin/newsletter/broadcast` with `mode: "preview"`. */
export const audiencePreviewSchema = z.object({
  matching: z.number(),
  sendable: z.number(),
  skippedNoConsent: z.number(),
  skippedSuppressed: z.number(),
  skippedHeld: z.number(),
});
export type AudiencePreview = z.infer<typeof audiencePreviewSchema>;

/** A test send's answer from the audited broadcast door. */
export const testSendResultSchema = z.object({
  sent: z.number(),
  failed: z.number(),
  total: z.number(),
});

/** A warm-up or full send's answer: the campaign it recorded and how many it queued. */
export const campaignQueuedSchema = z.object({
  campaignId: z.string(),
  queued: z.number(),
  /** Set when a repeated warm-up added nobody: how many the campaign already holds. */
  alreadyQueued: z.number().optional(),
});

/** `GET /api/admin/newsletter/broadcast`: the latest campaigns and their recipients by status. */
export const campaignListSchema = z.object({
  campaigns: z.array(
    z.object({
      id: z.string(),
      subject: z.string(),
      status: z.enum(["SENDING", "FINISHED"]),
      createdAt: z.string(),
      finishedAt: z.string().nullable(),
      queued: z.number(),
      sent: z.number(),
      failed: z.number(),
      unconfirmed: z.number(),
      skipped: z.array(z.object({ reason: z.string(), count: z.number() })),
    }),
  ),
});
export type CampaignListItem = z.infer<
  typeof campaignListSchema
>["campaigns"][number];

const leadCount = z.number().int().nonnegative();

/** One page of `GET /api/admin/leads`, with how many leads each status holds under the same search. */
export const leadPageSchema = z.object({
  leads: z.array(
    z.object({
      id: z.string(),
      sourceCategory: z.nativeEnum(LeadSource),
      companyName: z.string().nullable(),
      contactName: z.string(),
      contactEmail: z.string(),
      phone: z.string().nullable(),
      subject: z.string(),
      message: z.string(),
      status: z.nativeEnum(LeadStatus),
      createdAt: z.string(),
    }),
  ),
  counts: z.object({
    NEW: leadCount,
    CONTACTED: leadCount,
    QUALIFIED: leadCount,
    CLOSED_WON: leadCount,
    CLOSED_LOST: leadCount,
  }),
  pagination: pageMeta,
});
export type LeadRow = z.infer<typeof leadPageSchema>["leads"][number];

/** The `persona` filter of `GET /api/admin/users`: users holding that profile. */
export const userPersonaFilterSchema = z.enum(["EXPERT", "LEARNER"]);
export type UserPersonaFilter = z.infer<typeof userPersonaFilterSchema>;

/** The Users list's role filter: a persona the account holds, or its stored role. */
export const userRoleFilterSchema = z.enum([
  "LEARNER",
  "EXPERT",
  "ORG_OPERATOR",
  "STAFF",
  "ADMIN",
]);
export type UserRoleFilter = z.infer<typeof userRoleFilterSchema>;

/** The `verified` filter of `GET /api/admin/users`: experts who are, or are not, verified. */
export const userVerifiedFilterSchema = z.enum(["yes", "no"]);
export type UserVerifiedFilter = z.infer<typeof userVerifiedFilterSchema>;

const accountStatusSchema = z.object({
  state: z.enum(ACCOUNT_STATES),
  until: z.string().nullable(),
});

/** The query the user directory sends to `GET /api/admin/users`. */
export function userListSearchParams(filters: {
  page: number;
  search: string;
  role: UserRoleFilter | null;
  status: AccountState | null;
  verified: UserVerifiedFilter | null;
}): URLSearchParams {
  const params = new URLSearchParams({ page: String(filters.page) });
  if (filters.search) params.set("search", filters.search);
  // Expert and Learner are profiles the account holds; the rest are stored roles.
  const persona = userPersonaFilterSchema.safeParse(filters.role);
  if (persona.success) params.set("persona", persona.data);
  else if (filters.role) params.set("role", filters.role);
  if (filters.status) params.set("status", filters.status);
  if (filters.verified) params.set("verified", filters.verified);
  return params;
}

/** One page of `GET /api/admin/users`. */
export const userListPageSchema = z.object({
  users: z.array(
    z.object({
      id: z.string(),
      name: z.string().nullable(),
      email: z.string().nullable(),
      image: z.string().nullable(),
      role: z.nativeEnum(PlatformRole).nullable(),
      expertProfileId: z.string().nullable(),
      learnerProfileId: z.string().nullable(),
      status: accountStatusSchema,
      /** The expert profile's verification state; null without an expert profile. */
      verification: z.nativeEnum(ExpertVerificationStatus).nullable(),
      /** The latest session's last refresh; null when no session is stored. */
      lastActiveAt: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
});
export type UserListPageInput = z.input<typeof userListPageSchema>;
export type UserListItem = z.infer<typeof userListPageSchema>["users"][number];

/** Feedback about the product, as the staff feedback list sends it. */
export const platformFeedbackSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  rating: z.number().nullable(),
  category: z.nativeEnum(PlatformFeedbackCategory),
  status: z.nativeEnum(PlatformFeedbackStatus),
  user: z.object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    image: z.string().nullable(),
    role: z.string(),
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PlatformFeedback = z.infer<typeof platformFeedbackSchema>;

/** How many feedback each display state holds under the list's search, category and rating. */
const feedbackCountsSchema = z.object({
  new: z.number().int().nonnegative(),
  seen: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
});

export const feedbackPageSchema = z.object({
  feedbacks: z.array(platformFeedbackSchema),
  counts: feedbackCountsSchema,
  /** Every category in use, for the filter. */
  categories: z.array(z.nativeEnum(PlatformFeedbackCategory)),
  pagination: pageMeta,
});

const instant = z
  .union([z.string(), z.date()])
  .transform((v) => (typeof v === "string" ? v : v.toISOString()));

export const announcementSchema = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  isActive: z.boolean(),
  startDate: instant.nullable(),
  endDate: instant.nullable(),
  backgroundColor: z.string().nullable(),
  textColor: z.string().nullable(),
  linkUrl: z.string().nullable(),
  linkText: z.string().nullable(),
  createdAt: instant,
});
export type Announcement = z.infer<typeof announcementSchema>;

/** One page of `GET /api/announcements/manage`. */
export const announcementPageSchema = z.object({
  success: z.literal(true),
  data: z.array(announcementSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
});
export type AnnouncementPageInput = z.input<typeof announcementPageSchema>;

const namedPerson = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
});

/** One take-rate schedule, with the maker and the checker named. */
export const feeScheduleSchema = z.object({
  id: z.string(),
  marketplaceBps: z.number().int(),
  ownLinkBps: z.number().int(),
  effectiveFrom: instant,
  approvedAt: instant.nullable(),
  createdAt: instant,
  reason: z.string().nullable(),
  maker: namedPerson,
  checker: namedPerson.nullable(),
});
export type FeeSchedule = z.infer<typeof feeScheduleSchema>;

const feeExampleRailSchema = z.object({
  platformFeePaise: z.number().int().nonnegative(),
  expertReceivesPaise: z.number().int().nonnegative(),
});

/** One page of `GET /api/admin/fee-schedules`, with the rates in force now. */
export const feeSchedulePageSchema = z.object({
  schedules: z.array(feeScheduleSchema),
  active: z.object({
    marketplaceBps: z.number().int(),
    ownLinkBps: z.number().int(),
  }),
  /** One session priced at the rates in force; null while pricing refuses the GST setup. */
  example: z
    .object({
      sessionPaise: z.number().int().positive(),
      gstPaise: z.number().int().nonnegative(),
      marketplace: feeExampleRailSchema,
      ownLink: feeExampleRailSchema,
    })
    .nullable(),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
});
export type FeeSchedulePageInput = z.input<typeof feeSchedulePageSchema>;
