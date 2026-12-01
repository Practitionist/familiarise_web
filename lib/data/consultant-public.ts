import { Prisma } from "@prisma/client";
import { z } from "zod";

/**
 * Public projection for ConsultantProfile — the safe, non-PII scalar allowlist used
 * to `select` a consultant row anywhere it crosses a trust boundary (a public
 * response, or another principal's payload). Mirrors the vetted field set in
 * `getConsultantDetail`.
 *
 * PRIMARY control: the statutory-PII scalars (PAN, bank/SWIFT, TDS, residency,
 * MSME, ...) are deliberately absent, so a query built on this NEVER fetches them
 * from Postgres — default-deny at the source, so PII never enters app memory, logs,
 * or Sentry breadcrumbs. Spread it into a `select` and add the relations a surface
 * needs:
 *   `consultantProfile: { select: { ...consultantPublicScalars, user: {...}, ... } }`
 * (#946)
 */
export const consultantPublicScalars = {
  id: true,
  userId: true,
  domainId: true,
  description: true,
  experience: true,
  // #1300 — the RAW mean (`rating`) is deliberately NOT here. It is the
  // internal/staff number: unshrunk, unsuppressed, and 0 for a consultant nobody
  // has rated. Because this allowlist was the only public projection and it
  // carried `rating`, every surface built on it was structurally unable to read
  // the suppressed score and could only render the raw one — which is how the
  // public org directory came to print "5.0" for a consultant with a single
  // review and "0.0" for one with none, the two outcomes the threshold exists to
  // prevent. Removing it makes that a compile error rather than a rendering bug.
  //
  // NULL on either published column means SUPPRESSED, not "zero".
  publishedRatingOneToOne: true,
  publishedRatingGroup: true,
  ratedClientsOneToOne: true,
  ratedEventsGroup: true,
  headline: true,
  websiteUrl: true,
  twitterUrl: true,
  githubUrl: true,
  videoIntroUrl: true,
  languages: true,
  toolsAndTechnologies: true,
  mentoringStyle: true,
  offeringFormats: true,
  profileCompletionPercentage: true,
  isVerified: true,
  verificationStatus: true,
  totalMenteesHelped: true,
  scheduleType: true,
  // #1703 D1/D4 — how the consultant takes bookings; not PII.
  bookingMode: true,
  acceptingRequests: true,
  maxOpenRequests: true,
  isIndependent: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ConsultantProfileSelect;

/**
 * The `select` shape of the public scalar allowlist — for typing consumer payloads
 * whose `consultantProfile` is now projected down, e.g.
 * `GetPayload<{ include: { consultantProfile: { select: ConsultantPublicScalars & { user: {...} } } } }>`.
 * Type-only re-export so consumer type files needn't pull the runtime value (or zod).
 */
export type ConsultantPublicScalars = typeof consultantPublicScalars;

/** A certification as anyone may see it: never the private file's path, name or type. */
export const publicCertificationSelect = {
  id: true,
  name: true,
  issuingOrganization: true,
  issueDate: true,
  expiryDate: true,
  credentialId: true,
  credentialUrl: true,
  userId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CertificationSelect;

/** The user fields a viewer who is not the owner sees on someone's profile. */
export const publicProfileUserSelect = {
  id: true,
  name: true,
  image: true,
  profileDisplayImage: true,
  bio: true,
  city: true,
  country: true,
  linkedinUrl: true,
  timezone: true,
  workExperiences: {
    orderBy: [{ isCurrent: "desc" }, { startDate: "desc" }],
  },
  education: { orderBy: { endYear: "desc" } },
  certifications: {
    orderBy: { issueDate: "desc" },
    select: publicCertificationSelect,
  },
} satisfies Prisma.UserSelect;

/**
 * The statutory-PII scalars that `consultantPublicScalars` omits — an explicit
 * denylist for documentation and for the Zod output tripwire below. Any new
 * sensitive ConsultantProfile field MUST be added here AND kept out of
 * `consultantPublicScalars`.
 */
export const CONSULTANT_PII_FIELDS = [
  "panNumber",
  "ibanOrAccount",
  "swiftBic",
  "bankCurrency",
  "residencyStatus",
  "taxEntityType",
  "providerCountry",
  "tdsRateBps",
  "tdsSection",
  "tdsLowerRateCert",
  "tdsLowerRateCertRateBps",
  "tdsLowerRateCertValidFrom",
  "tdsLowerRateCertValidTo",
  "rbiPurposeCode",
  "udyamNumber",
  "msmeStatus",
  "writtenAgreementWithFamiliarise",
] as const;

/**
 * ConsultantProfile columns that are INTERNAL rather than statutory PII — kept out
 * of the allowlist for a product reason and rejected here for the same one.
 */
export const CONSULTANT_INTERNAL_SCORE_FIELDS = [
  // #1300 — the raw, unshrunk, unsuppressed mean: 5.0 for a consultant with one
  // review and 0 for one with none, the two outcomes the publication threshold
  // exists to prevent. #1554 dropped the column; the name stays rejected here so
  // a producer that reintroduces it by hand fails closed.
  "rating",
] as const;

/**
 * Sensitive ConsultantProfile RELATIONS (financial / compliance) that must never be
 * selected into a public payload. `consultantPublicScalars` already excludes them
 * (it is scalars-only), so this is the defense-in-depth list the Zod tripwire also
 * checks: if a future query accidentally selects one, the parse fails closed. (#946)
 */
export const CONSULTANT_SENSITIVE_RELATIONS = [
  "earnings",
  "payouts",
  "payoutAccounts",
  "taxInfo",
  "tdsRecords",
  "tdsAdjustments",
  "verificationRequests",
] as const;

/**
 * Zod OUTPUT contract for the flat public consultant API responses — defense-in-depth
 * over the `select` allowlist. It declares the safe consultant scalars, `.passthrough()`s
 * the relations (so nothing legitimate is dropped), and hard-fails via `.superRefine`
 * if ANY PII key is present. Net effect: `consultantPublicApiSchema.parse(row)` returns
 * the row unchanged when clean, but FAILS CLOSED (throws → the route 500s) rather than
 * ever leaking, if a future query drifts and re-introduces a PII column.
 */
export const consultantPublicApiSchema = z
  .object({
    id: z.string(),
    userId: z.string().nullish(),
    domainId: z.string().nullish(),
    description: z.string().nullish(),
    experience: z.number().nullish(),
    // #1300 — the four PUBLISHED score columns, and no `rating`. This schema still
    // declared the raw mean after `consultantPublicScalars` dropped it, so the
    // tripwire meant to mirror the allowlist licensed exactly the field the
    // allowlist exists to withhold — while `.passthrough()` let the columns that
    // replaced it through unvalidated. NULL on either published rating means
    // SUPPRESSED, never zero, so `nullish` here is load-bearing.
    publishedRatingOneToOne: z.number().min(0).max(5).nullish(),
    publishedRatingGroup: z.number().min(0).max(5).nullish(),
    ratedClientsOneToOne: z.number().int().min(0).nullish(),
    ratedEventsGroup: z.number().int().min(0).nullish(),
    headline: z.string().nullish(),
    websiteUrl: z.string().nullish(),
    twitterUrl: z.string().nullish(),
    githubUrl: z.string().nullish(),
    videoIntroUrl: z.string().nullish(),
    languages: z.array(z.string()).optional(),
    toolsAndTechnologies: z.array(z.string()).optional(),
    mentoringStyle: z.string().nullish(),
    offeringFormats: z.array(z.string()).optional(),
    profileCompletionPercentage: z.number().nullish(),
    isVerified: z.boolean().nullish(),
    verificationStatus: z.string().nullish(),
    totalMenteesHelped: z.number().nullish(),
    scheduleType: z.string().nullish(),
    bookingMode: z.string().nullish(),
    acceptingRequests: z.boolean().nullish(),
    maxOpenRequests: z.number().int().nullish(),
    isIndependent: z.boolean().nullish(),
    createdAt: z.union([z.string(), z.date()]).optional(),
    updatedAt: z.union([z.string(), z.date()]).optional(),
  })
  .passthrough()
  .superRefine((val, ctx) => {
    for (const f of [
      ...CONSULTANT_PII_FIELDS,
      ...CONSULTANT_SENSITIVE_RELATIONS,
      ...CONSULTANT_INTERNAL_SCORE_FIELDS,
    ]) {
      if (f in val) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Sensitive field/relation "${f}" must not appear in a public consultant payload`,
        });
      }
    }
  });

export type ConsultantPublic = z.infer<typeof consultantPublicApiSchema>;
