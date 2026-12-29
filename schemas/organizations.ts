// schemas/organizations.ts
//
// Zod schemas for the `/api/organizations/**` route family — both
// outbound payloads (the dashboard sends to the server) and inbound
// responses (the server sends back). Mirrors what the route handlers
// declare with `z.object(...)` so a server-side change without a
// client-side update fails at parse time, not at render time.
//
// Convention: only put schemas here that are reused across two or more
// call sites. Anything truly one-off (e.g. a wizard step's local form
// shape) lives at the top of the consuming file under
// `components/organization/create-wizard/schemas.ts`.

import { OrgDirectoryType } from "@prisma/client";
import { z } from "zod";
import { idSchema } from "@/schemas/common/id";
import { REGISTERED_ADDRESS_PATCH_FIELDS } from "@/schemas/registered-address";
import { OrgOnboardingSchema } from "@/utils/onboarding";
import { webUrlSchema } from "@/schemas/url";

/** The credit limit's old body key: refused, so a stale client never has its limit silently dropped. */
export const RetiredCreditLimitKeySchema = z
  .undefined({
    message:
      "Send the credit limit as creditLimitPaise (paise; null = unlimited).",
  })
  .optional();
import {
  MEMBER_PERSONA_REQUIRED,
  MemberRoleSchema,
  PersonaSchema,
  SelfServiceFundingSourceSchema,
  memberHoldsPersona,
} from "@/lib/labels/org-labels";

// ───────────────────────────── Organization ─────────────────────────────

export const OrganizationSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  slug: z.string(),
  canSponsor: z.boolean().optional(),
  canHost: z.boolean().optional(),
});

export const CreateOrganizationResponseSchema = z.object({
  organization: OrganizationSummarySchema,
});

// Outbound payload for POST /api/organizations.
// Mirror the server's `CreateBodySchema` (app/api/organizations/route.ts)
// but only enforce the fields the wizard touches; the server keeps full
// authority on defaults (currency, dataResidencyRegion, requiresPO).
export const CreateOrganizationPayloadSchema = z.object({
  name: z.string().trim().min(2).max(200),
  billingEmail: z.string().email().max(320),
  canSponsor: z.boolean(),
  canHost: z.boolean(),
  description: z.string().max(5000).optional(),
  industry: z.string().max(120).optional(),
  sizeBucket: z.string().optional(),
  directoryType: z.nativeEnum(OrgDirectoryType).optional(),
  website: webUrlSchema().optional(),
  // TODO(#714): PERSONAL on a sponsor org is reimbursement-only today —
  // member pays from their own card, the org gets a tag for reporting,
  // but there is no member-spend / reimbursement-report dashboard
  // surface yet. The wizard's BillingStep mounts a WIP banner when
  // PERSONAL is selected so operators see the gap.
  fundingSource: SelfServiceFundingSourceSchema.optional(),
  paymentTermsDays: z.number().int().min(0).max(180).optional(),
  gstStateCode: z
    .string()
    .regex(/^\d{2}$/)
    .optional(),
  ...REGISTERED_ADDRESS_PATCH_FIELDS,
  /** First-time owner: completes onboarding in the org-create transaction. */
  onboarding: OrgOnboardingSchema.optional(),
});

// PATCH /api/organizations/[orgId] — fields the dashboard surfaces.
// The wizard's Review step sends branding fields; the Settings page
// adds slug, capability flags, and the standard profile fields. Other
// PATCH fields (gstin, pan, gstStateCode, etc.) flow through their own
// dedicated forms and aren't validated here.
export const PatchOrganizationPayloadSchema = z.object({
  name: z.string().trim().min(2).max(200).optional(),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2)
    .max(80)
    .regex(
      /^[a-z0-9-]+$/,
      "Slug may only contain lowercase letters, digits, and hyphens",
    )
    .optional(),
  description: z.string().max(5000).nullable().optional(),
  industry: z.string().max(120).nullable().optional(),
  website: webUrlSchema().nullable().optional(),
  billingEmail: z.string().email().max(320).optional(),
  paymentTermsDays: z.number().int().min(0).max(180).optional(),
  canSponsor: z.boolean().optional(),
  canHost: z.boolean().optional(),
  isPublic: z.boolean().optional(),
  primaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Hex colour required")
    .nullable()
    .optional(),
  secondaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Hex colour required")
    .nullable()
    .optional(),
  // MSME declaration (#1230) — mirrors the server PATCH schema; feeds the
  // 15/45-day payout-deadline engine.
  msmeStatus: z.enum(["NONE", "MICRO", "SMALL", "MEDIUM"]).optional(),
  msmeWrittenAgreementOnFile: z.boolean().optional(),
});

// ───────────────────────────── Members ─────────────────────────────

/** #1527 — the statuses a roster lists; ERASED tombstones never leave the server. */
export const MEMBER_LIST_STATUSES = [
  "ACTIVE",
  "PENDING",
  "SUSPENDED",
  "REMOVED",
] as const;

const MemberStatusSchema = z.enum(MEMBER_LIST_STATUSES);

export const MemberRowSchema = z.object({
  id: z.string(),
  // memberId is the BetterAuth bridge row id — server returns it for
  // legacy callers; the dashboard mostly uses `id` (OrgMembership.id).
  memberId: z.string().optional(),
  role: MemberRoleSchema,
  persona: PersonaSchema.nullable(),
  status: MemberStatusSchema,
  // Payout routing for expert members (SELF / ORGANIZATION). Absent
  // unless the viewer holds `payouts.read` (#1527): never default it, or an
  // edit would write SELF over ORGANIZATION.
  payoutRecipient: z.enum(["SELF", "ORGANIZATION"]).optional(),
  createdAt: z.string(),
  departmentLabel: z.string().nullish(),
  // The expert-persona row's secondary line.
  expertProfile: z
    .object({
      headline: z.string().nullable(),
      publishedRating: z.number().nullable(),
      ratedReviewerCount: z.number().int().nonnegative(),
      isVerified: z.boolean(),
    })
    .nullable()
    .optional(),
  user: z.object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string(),
    image: z.string().nullable(),
  }),
});
export type MemberRow = z.infer<typeof MemberRowSchema>;

/** #902 — shared members page size. The SSR prefetch (lib/data/org-members) and
 *  the client's first query MUST use this same value (and matching queryKey) or
 *  hydration silently misses and the roster re-fetches on mount. Lives here (a
 *  client-safe module, no prisma) so both sides can import it. */
export const ORG_MEMBERS_PER_PAGE = 25;

export const MEMBER_LIST_SORTS = ["name", "role", "joined"] as const;

/** "EXPERT,LEARNER" → ["EXPERT", "LEARNER"]; an empty list is no filter. */
function csvList<T extends z.ZodTypeAny>(item: T, max: number) {
  return z.preprocess((value) => {
    if (typeof value !== "string") return value;
    const parts = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length ? parts : undefined;
  }, z.array(item).min(1).max(max).optional());
}

const optionalText = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((v) => v || undefined);

/** GET /api/organizations/[orgId]/members query (#1527). */
export const MembersListQuerySchema = z.object({
  q: optionalText,
  role: csvList(MemberRoleSchema, Object.keys(MemberRoleSchema.enum).length),
  persona: csvList(PersonaSchema, Object.keys(PersonaSchema.enum).length),
  // Absent = every listed status; ERASED is not accepted.
  status: csvList(MemberStatusSchema, MEMBER_LIST_STATUSES.length),
  departmentLabel: optionalText,
  sort: z.enum(MEMBER_LIST_SORTS).default("name"),
  dir: z.enum(["asc", "desc"]).default("asc"),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  perPage: z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .default(ORG_MEMBERS_PER_PAGE),
});
export type MembersListQuery = z.infer<typeof MembersListQuerySchema>;

/**
 * The Members tab's URL (`useListParams`: `sort=-joined`, status defaulting to
 * Active) → the API query. A bad value falls back to its default rather than
 * failing the whole list. Shared by the SSR prefetch and the client so both
 * build the same query key (#902).
 */
export function membersListQueryFromUrl(
  get: (key: string) => string | null | undefined,
): MembersListQuery {
  const rawSort = get("sort") ?? "";
  const raw: Record<string, string | undefined> = {
    q: get("q") ?? undefined,
    role: get("role") ?? undefined,
    persona: get("persona") ?? undefined,
    status: get("status") ?? "ACTIVE",
    sort: rawSort.replace(/^-/, "") || undefined,
    dir: rawSort.startsWith("-") ? "desc" : undefined,
    page: get("page") ?? undefined,
  };
  const parsed = MembersListQuerySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const bad = new Set(parsed.error.issues.map((i) => String(i.path[0])));
  if (bad.has("sort")) bad.add("dir");
  return MembersListQuerySchema.parse({
    ...Object.fromEntries(Object.entries(raw).filter(([k]) => !bad.has(k))),
    ...(bad.has("status") && { status: "ACTIVE" }),
  });
}

export function membersListKey(orgId: string, query: MembersListQuery) {
  return ["org-members", orgId, query] as const;
}

export interface MembersListResult {
  members: MemberRow[];
  total: number;
  /** Per role under the status filter, for the role chips. */
  counts: Partial<Record<MemberRow["role"], number>>;
  /** Per persona under the status filter, for the persona chips. */
  personaCounts: Partial<Record<NonNullable<MemberRow["persona"]>, number>>;
  /** The departments in use here, for the filter. */
  departments: string[];
}

export const MembersListResponseSchema = z.object({
  data: z.array(MemberRowSchema).default([]),
  meta: z
    .object({
      total: z.number().int().nonnegative(),
      page: z.number().int().positive(),
      perPage: z.number().int().positive(),
    })
    .optional(),
  counts: z
    .partialRecord(MemberRoleSchema, z.number().int().nonnegative())
    .optional(),
  personaCounts: z
    .partialRecord(PersonaSchema, z.number().int().nonnegative())
    .optional(),
  departments: z.array(z.string()).optional(),
});

// PATCH body shared with the edit-member dialog. At least one field must be
// set; the server enforces a `.refine()` on the same constraint, so this
// mirror prevents an empty PATCH from ever leaving the client. `persona: null`
// removes the persona; absent leaves it.
export const UpdateMemberPayloadSchema = z
  .object({
    role: MemberRoleSchema.optional(),
    persona: PersonaSchema.nullable().optional(),
    status: MemberStatusSchema.optional(),
    departmentLabel: z.string().max(100).nullable().optional(),
    // Payout routing for an expert member (SELF → personal account,
    // ORGANIZATION → org absorbs + distributes). Server only honours it on
    // members with the EXPERT persona.
    payoutRecipient: z.enum(["SELF", "ORGANIZATION"]).optional(),
  })
  .refine(
    (v) =>
      v.role !== undefined ||
      v.persona !== undefined ||
      v.status !== undefined ||
      v.departmentLabel !== undefined ||
      v.payoutRecipient !== undefined,
    {
      message:
        "Provide at least one of role, persona, status, or payout recipient",
    },
  );

// ───────────────────────────── Invitations ─────────────────────────────

const InvitationStatusSchema = z.enum([
  "PENDING",
  "ACCEPTED",
  "CANCELED",
  "EXPIRED",
]);

/**
 * Whether an invitation's newest email went out. `not_sent` hides a bounce or complaint on purpose:
 * it is about someone who is not a member yet.
 */
export const InvitationEmailDeliverySchema = z.enum([
  "sent",
  "sending",
  "not_sent",
  "daily_limit",
]);
export type InvitationEmailDelivery = z.infer<
  typeof InvitationEmailDeliverySchema
>;

/** The account's sending stop, when invitation email is paused until `until`. */
export const SendingStopNoticeSchema = z.object({
  reason: z.enum(["DAILY_QUOTA", "MONTHLY_QUOTA", "RATE_LIMIT"]),
  until: z.string(),
});

/** Set when a send met the organisation's daily limit; null `freesAt` when the time is not known. */
export const InvitationDailyLimitSchema = z.object({
  freesAt: z.string().nullable(),
});

/** The 429 of a re-send the daily limit refused, with nothing written. */
export const InvitationDailyLimitRefusalSchema =
  InvitationDailyLimitSchema.extend({
    error: z.string(),
    code: z.literal("INVITE_EMAIL_DAILY_LIMIT"),
  });

export const InvitationRowSchema = z.object({
  id: z.string(),
  /** The accept link's secret; the copy-link action builds the URL from it. */
  token: z.string(),
  email: z.string().email(),
  // A OrgRole; kept loose so a future role addition doesn't crash the table.
  role: z.string(),
  persona: z.string().nullable(),
  status: InvitationStatusSchema,
  expiresAt: z.string(),
  createdAt: z.string(),
  inviterId: z.string().nullable(),
  emailDelivery: InvitationEmailDeliverySchema,
});
export type InvitationRow = z.infer<typeof InvitationRowSchema>;

export const InvitationsListResponseSchema = z.object({
  data: z.array(InvitationRowSchema).default([]),
  /** The organisation's invitation emails in the rolling day; `freesAt` once the limit is reached. */
  emailAllowance: z.object({
    limit: z.number().int(),
    used: z.number().int(),
    freesAt: z.string().nullable(),
  }),
  sendingStop: SendingStopNoticeSchema.nullable(),
});

/**
 * POST /invitations/[invitationId]/resend. `delivery` is `sending`, and `newLink` null,
 * when the answer went before they were known.
 */
export const ResendInvitationResponseSchema = z.object({
  invitation: z.object({
    id: z.string(),
    status: InvitationStatusSchema,
    expiresAt: z.string(),
  }),
  newLink: z.boolean().nullable(),
  delivery: InvitationEmailDeliverySchema,
  sendingStop: SendingStopNoticeSchema.nullable(),
});

/** POST /invitations/send-unsent. `remaining` > 0: unsent invitations this request did not reach. */
export const SendUnsentInvitationsResponseSchema = z.object({
  reissued: z.number().int(),
  /** Of these, the expired ones that got a new link. */
  newLinks: z.number().int(),
  sent: z.number().int(),
  notSent: z.number().int(),
  ownerOnly: z.number().int(),
  remaining: z.number().int(),
  sendingStop: SendingStopNoticeSchema.nullable(),
  dailyLimit: InvitationDailyLimitSchema.nullable(),
});
export type SendUnsentInvitationsResponse = z.infer<
  typeof SendUnsentInvitationsResponseSchema
>;

// POST /api/organizations/[orgId]/members/bulk-import — up to 200 entries a request.
export const BulkImportEntrySchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  // Kept for the CSV shape; the invitee chooses their own name at signup.
  name: z.string().trim().min(1).max(200),
});
export const BULK_IMPORT_MAX_ENTRIES = 200;
export const BulkImportRequestSchema = z.object({
  entries: z.array(BulkImportEntrySchema).min(1).max(BULK_IMPORT_MAX_ENTRIES),
  /** One per import, the same on every request of it: an entry posted again is issued once. */
  importId: z.string().uuid(),
});

/** What one request of an import did; post `notReached` and `inFlight` again under the same `importId`. */
export const BulkImportResponseSchema = z.object({
  invited: z.number().int(),
  failed: z.number().int(),
  results: z.array(
    z.object({
      email: z.string(),
      ok: z.boolean(),
      invitationId: z.string().optional(),
      delivery: InvitationEmailDeliverySchema.optional(),
      error: z.string().optional(),
    }),
  ),
  notReached: z.array(z.string()),
  inFlight: z.array(z.string()),
  sendingStop: SendingStopNoticeSchema.nullable(),
  dailyLimit: InvitationDailyLimitSchema.nullable(),
});
export type BulkImportResponse = z.infer<typeof BulkImportResponseSchema>;

// POST /api/organizations/[orgId]/invitations — the body both the dialogs and
// the route parse. Persona EXPERT needs canHost and LEARNER canSponsor; the
// route refuses with EXPERT_REQUIRES_CANHOST / LEARNER_REQUIRES_CANSPONSOR.
export const CreateInvitationPayloadSchema = z
  .object({
    email: z.string().email().max(320),
    role: MemberRoleSchema,
    persona: PersonaSchema.nullable().default(null),
    // Default 14 days, at most 30, so tokens do not sit in inboxes indefinitely.
    expiresInDays: z.coerce.number().int().min(1).max(30).default(14),
  })
  .refine(memberHoldsPersona, MEMBER_PERSONA_REQUIRED);

/** POST /invitations: the invitation, and whether its email is on its way or over the daily limit. */
export const CreateInvitationResponseSchema = z.object({
  invitation: InvitationRowSchema.omit({ emailDelivery: true }),
  emailDelivery: z.enum(["sending", "daily_limit"]),
});

// ───────────────────────────── SSO ─────────────────────────────

export const SsoProviderRowSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  issuer: z.string(),
  // Comma-separated: one provider may cover several verified domains.
  domain: z.string(),
  providerType: z.literal("oidc"),
  // False until platform staff approve the provider; sign-in through it is
  // refused until then.
  domainVerified: z.boolean(),
  // Set by the first SSO sign-in through it by an org OWNER; enforcement
  // needs a proven provider.
  provenAt: z.string().nullable(),
  // Built server-side from BETTER_AUTH_URL, the origin the plugin redirects to.
  callbackUrl: z.string(),
});

export const SsoSettingsResponseSchema = z.object({
  settings: z.object({
    enforceSSO: z.boolean(),
    // A JIT join is MEMBER with the LEARNER persona; the server enforces it
    // and the client schema mirrors it at the parse boundary.
    defaultPersonaForAutoJoin: z.literal("LEARNER"),
  }),
  providers: z.array(SsoProviderRowSchema).default([]),
});
export type SsoSettingsResponse = z.infer<typeof SsoSettingsResponseSchema>;

// PATCH /api/organizations/[orgId]/sso — outbound.
export const PatchSsoSettingsPayloadSchema = z.object({
  enforceSSO: z.boolean().optional(),
  // Locked to LEARNER; the server refuses any other persona with 400.
  defaultPersonaForAutoJoin: z.literal("LEARNER").optional(),
});

// POST /api/organizations/[orgId]/sso/providers — outbound. SSO is
// OIDC-only; PKCE and scopes are fixed server-side.
const OidcConfigSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  discoveryEndpoint: z.string().url(),
});
// No providerId: the server generates it.
export const CreateSsoProviderPayloadSchema = z.object({
  domains: z.array(z.string().min(1)).min(1),
  issuer: z.string().min(1),
  providerType: z.literal("oidc"),
  oidcConfig: OidcConfigSchema,
});
export type CreateSsoProviderPayload = z.infer<
  typeof CreateSsoProviderPayloadSchema
>;

// PATCH /api/organizations/[orgId]/sso/providers/[providerId] — outbound.
export const UpdateSsoProviderPayloadSchema = z.object({
  clientSecret: z.string().min(1).optional(),
  domains: z.array(z.string().min(1)).min(1).optional(),
});
export type UpdateSsoProviderPayload = z.infer<
  typeof UpdateSsoProviderPayloadSchema
>;

// ───────────────────────────── Programs ─────────────────────────────

export const CoveredPlanTypeSchema = z.enum([
  "CONSULTATION",
  "CLASS",
  "WEBINAR",
  "MENTORSHIP",
]);

export const BillingCycleSchema = z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]);
export const OverageBehaviorSchema = z.enum([
  "BLOCK",
  "CHARGE_MEMBER",
  "CHARGE_ORG",
]);
export const ChargeMemberSettlementModeSchema = z.enum([
  "CHECKOUT_COPAY",
  "POST_HOC_LINK",
]);
export const ProgramStatusSchema = z.enum([
  "ACTIVE",
  "PAUSED",
  "EXPIRED",
  "CANCELLED",
]);

export const LicensedSeatConfigSchema = z.object({
  ratePerSeatPaise: z.number().int().min(0),
  cycle: BillingCycleSchema,
  coveredEngagementsPerCycle: z.number().int().min(0).nullable().optional(),
  overageBehavior: OverageBehaviorSchema.optional(),
  chargeMemberSettlementMode: ChargeMemberSettlementModeSchema.optional(),
  priceCapPerEngagementPaise: z.number().int().positive().nullable().optional(),
  overageSurchargeBps: z.number().int().min(0).max(10000).nullable().optional(),
  maxOveragePerCyclePaise: z.number().int().positive().nullable().optional(),
});

export const CreditPoolConfigSchema = z.object({
  cycle: BillingCycleSchema,
  creditBudgetPaise: z.number().int().min(100).multipleOf(100),
  creditBudgetPerCycle: z
    .never({
      message: "creditBudgetPerCycle is now creditBudgetPaise, in paise",
    })
    .optional(),
  overageBehavior: OverageBehaviorSchema.optional(),
  chargeMemberSettlementMode: ChargeMemberSettlementModeSchema.optional(),
  priceCapPerEngagementPaise: z.number().int().positive().nullable().optional(),
  overageSurchargeBps: z.number().int().min(0).max(10000).nullable().optional(),
  maxOveragePerCyclePaise: z.number().int().positive().nullable().optional(),
});

export const CreateProgramSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("LICENSED_SEAT"),
    contractId: z.string().min(1),
    name: z.string().min(2).max(120),
    coveredPlanTypes: z.array(CoveredPlanTypeSchema).default([]),
    licensedSeatConfig: LicensedSeatConfigSchema,
    forceOverlap: z.boolean().default(false),
  }),
  z.object({
    type: z.literal("CREDIT_POOL"),
    contractId: z.string().min(1),
    name: z.string().min(2).max(120),
    coveredPlanTypes: z.array(CoveredPlanTypeSchema).default([]),
    creditPoolConfig: CreditPoolConfigSchema,
    forceOverlap: z.boolean().default(false),
  }),
]);
export const CreateProgramPayloadSchema = CreateProgramSchema;
export type CreateProgramPayload = z.infer<typeof CreateProgramSchema>;

export const UpdateProgramSchema = z
  .object({
    name: z.string().min(2).max(120).optional(),
    status: ProgramStatusSchema.optional(),
    archived: z.boolean().optional(),
    coveredPlanTypes: z.array(CoveredPlanTypeSchema).optional(),
    ratePerSeatPaise: z.number().int().min(0).optional(),
    coveredEngagementsPerCycle: z.number().int().min(1).nullable().optional(),
    creditBudgetPaise: z.number().int().min(100).multipleOf(100).optional(),
    creditBudgetPerCycle: z
      .never({
        message: "creditBudgetPerCycle is now creditBudgetPaise, in paise",
      })
      .optional(),
    overageBehavior: OverageBehaviorSchema.optional(),
    chargeMemberSettlementMode: ChargeMemberSettlementModeSchema.optional(),
    overageSurchargeBps: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .nullable()
      .optional(),
    priceCapPerEngagementPaise: z
      .number()
      .int()
      .positive()
      .nullable()
      .optional(),
    maxOveragePerCyclePaise: z.number().int().positive().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "PATCH body must contain at least one field",
  });
export const UpdateProgramPayloadSchema = UpdateProgramSchema;
export type UpdateProgramPayload = z.infer<typeof UpdateProgramSchema>;

// ─────────────────────────── Checkout preview ───────────────────────────

/** What the checkout payer picker sends to `.../checkout/overage-preview`. */
export const CheckoutPreviewQuerySchema = z.object({
  planType: CoveredPlanTypeSchema,
  planId: z.string().min(1),
  /** The class batch being bought: its sessions left and their price are read from it. */
  eventId: z.string().min(1).optional(),
  /** The code the page has applied, so the quote takes the same discount as checkout. */
  discountCode: z.string().min(1).optional(),
  /** A mentorship's start and the plan it renews, as checkout takes them: they name the period whose limit it uses. */
  schedulingPeriodStartsAt: z.string().datetime().optional(),
  renewsMentorshipId: idSchema.optional(),
});

/** The preview fields the payer picker reads; `fundingRefusal` is checkout's own refusal for this payer. */
export const CheckoutPreviewResponseSchema = z.object({
  applicable: z.boolean(),
  programName: z.string().nullable(),
  marginalPaise: z.number(),
  willExceedCap: z.boolean(),
  willBlock: z.boolean(),
  chargeTo: z.enum(["MEMBER", "ORG"]).nullable(),
  /** How many of a mentorship's sessions a programme that blocks takes in the period it starts in; null when no limit applies. */
  sessionsFit: z
    .object({
      fit: z.number(),
      total: z.number(),
      /** That period's start when it comes after today's; null for today's. */
      from: z.string().nullable(),
    })
    .nullable(),
  fundingRefusal: z
    .object({ code: z.string(), message: z.string() })
    .nullable(),
});
export type CheckoutPreviewResponse = z.infer<
  typeof CheckoutPreviewResponseSchema
>;

/** POST /api/organizations/invitations/accept: the link's token, never the invitation id. */
export const InvitationAcceptBodySchema = z.object({
  token: idSchema,
  /** The invitee agreed to the sign-up purposes on the accept page. */
  grantConsent: z.literal(true).optional(),
});
export type InvitationAcceptBody = z.infer<typeof InvitationAcceptBodySchema>;

/** Why an accept was refused; the invite page shows one screen per code. */
export const InvitationRefusalCodeSchema = z.enum([
  "INVITATION_NOT_FOUND",
  "INVITATION_NOT_FOR_YOU",
  "INVITATION_EMAIL_UNVERIFIED",
  "INVITATION_EXPIRED",
  "INVITATION_CANCELLED",
  "INVITATION_ALREADY_ACCEPTED",
  "ALREADY_MEMBER",
  "ONBOARDING_REQUIRED",
  "CONSENT_REQUIRED",
  "ORG_NOT_FOUND",
  "ORG_NOT_ACCEPTING",
  "MEMBERSHIP_ERASED",
  "NOT_AN_EXPERT",
]);
export type InvitationRefusalCode = z.infer<typeof InvitationRefusalCodeSchema>;

/** The body the invite page sends to accept. */
export function invitationAcceptBody(
  token: string,
  grantConsent: boolean,
): InvitationAcceptBody {
  return grantConsent ? { token, grantConsent: true } : { token };
}
