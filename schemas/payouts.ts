// schemas/payouts.ts
import { z } from "zod";
import { PayoutStatus } from "@prisma/client";
import { normalisePanHolderName } from "@/lib/payments/payouts/holder-name-match";
import { REVIEW_VERSION } from "@/lib/payments/payouts/review-versions";

import { listDateRangeShape } from "@/lib/backoffice/list-date-range";
import { PAYOUT_STATUS_GROUPS } from "@/lib/backoffice/payout-status-groups";

/** POST /api/admin/payouts — batch creation moves real money, so the id
 *  list is closed-shape: a non-empty array of id strings, capped so one
 *  request cannot enqueue an unbounded batch. */
export const adminPayoutBatchSchema = z.object({
  consultantProfileIds: z.array(z.string().min(1).max(128)).min(1).max(200),
});

export type AdminPayoutBatchInput = z.infer<typeof adminPayoutBatchSchema>;

/** GET /api/admin/payouts — filter/pagination bounds. `limit`/`offset` were
 *  raw parseInt (NaN-able); status/search/orgId are bounded passthroughs. */
export const adminPayoutsQuerySchema = z.object({
  // Closed enum: an unknown status is a 400 here, never a Prisma error.
  status: z.nativeEnum(PayoutStatus).nullish(),
  // The Payouts list filters by what an operator acts on; ignored when `status` is set.
  group: z.enum(PAYOUT_STATUS_GROUPS).nullish(),
  kind: z.enum(["INSTANT"]).nullish(),
  search: z.string().max(200).nullish(),
  orgId: z.string().max(128).nullish(),
  // "1" lists only the payouts parked for reconciliation.
  needsReconciliation: z.enum(["1"]).nullish(),
  // "csv" answers with the whole filtered list as a file, without paging.
  format: z.enum(["csv"]).nullish(),
  ...listDateRangeShape,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export type AdminPayoutsQuery = z.infer<typeof adminPayoutsQuerySchema>;

/** A RazorpayX payout id, as an operator copies it from the RazorpayX dashboard. */
export const gatewayPayoutIdSchema = z
  .string()
  .regex(/^pout_[A-Za-z0-9]{6,40}$/, "Expected a RazorpayX payout id (pout_…)");

/** GET /api/admin/org-payouts — the org payouts console's filters. */
export const adminOrgPayoutsQuerySchema = z.object({
  status: z.nativeEnum(PayoutStatus).nullish(),
  orgId: z.string().max(128).nullish(),
  // "1" lists only the payouts parked for reconciliation.
  needsReconciliation: z.enum(["1"]).nullish(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

/** PATCH /api/consultant/payout-accounts/[id] — only two mutations exist
 *  (reverify, set-default); unknown keys are stripped, wrong types 400. */
export const payoutAccountPatchSchema = z.object({
  action: z.enum(["reverify"]).optional(),
  isDefault: z.boolean().optional(),
});

export type PayoutAccountPatchInput = z.infer<typeof payoutAccountPatchSchema>;

/** PUT /api/consultant/tax-info — the expert's own tax details. */
export const consultantTaxInfoSchema = z.object({
  panNumber: z.string().length(10).optional(),
  // Required with a PAN: once the PAN is verified this is the name every payout account must match.
  panHolderName: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .transform(normalisePanHolderName)
    .optional(),
  gstin: z.string().length(15).optional(),
  country: z.string().length(2).optional(),
  // Nullable and read fail-closed: no declared entity type means no ₹5L 194-O exemption.
  taxEntityType: z
    .enum(["INDIVIDUAL", "HUF", "PARTNERSHIP", "LLP", "COMPANY"])
    .optional(),
  // The MSME declaration sets the payout deadline; the route checks the Udyam format.
  msmeStatus: z.enum(["NONE", "MICRO", "SMALL", "MEDIUM"]).optional(),
  udyamNumber: z.string().max(19).nullable().optional(),
  msmeWrittenAgreement: z.boolean().optional(),
});

export type ConsultantTaxInfoInput = z.infer<typeof consultantTaxInfoSchema>;

/** POST /api/admin/users/[userId]/tax-info/verify-pan — the decision, and the PAN ending and stated name the administrator reviewed. */
export const verifyPanShape = {
  decision: z.enum(["VERIFY", "REJECT"]),
  reviewedPanLast4: z.string().length(4),
  // Null when no name is stated beside the PAN; such a PAN can be rejected but not verified.
  reviewedPanHolderName: z.string().nullable(),
  // The stamp of the PAN record the page showed (`panReviewVersion`), so a replaced PAN is never attested.
  reviewedPanVersion: z.string().regex(REVIEW_VERSION),
};
