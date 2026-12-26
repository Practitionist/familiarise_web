import { z } from "zod";

import { validateContractLicenseInput } from "@/lib/enterprise/contract-license-validation";

export const ContractStatusSchema = z.enum([
  "DRAFT",
  "ACTIVE",
  "EXPIRED",
  "TERMINATED",
]);

/**
 * What the person was told they'll be invoiced, tax included, for the licence
 * days already used. Omitted means nothing; the server refuses any other amount.
 */
export const LicenceBillPaiseSchema = z.number().int().min(0).optional();

const LicenseCycleSchema = z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]);

/** `POST /api/organizations/[orgId]/contracts`. */
export const CreateContractBodySchema = z
  .object({
    billingAccountId: z.string().min(1),
    // Required to sign (status ACTIVE) when the org has requiresPO=true.
    purchaseOrderId: z.string().min(1).nullable().optional(),
    // `effectiveFrom` defaults to now so a contract created via API
    // takes effect immediately unless the caller specifies otherwise.
    effectiveFrom: z.coerce.date().default(() => new Date()),
    effectiveTo: z.coerce.date().nullable().optional(),
    // NET-30 is the Indian B2B standard (and the MSME-healthy one): cash comes
    // back in one month, not two. Negotiated terms up to 120d stay available
    // per-contract; this default only binds rows created without an explicit
    // term. Existing contracts are untouched.
    paymentTermsDays: z.coerce.number().int().min(1).max(120).default(30),
    // Evergreen by default with termination-for-convenience (supersede flow):
    // a lapsed contract silently closes programmes and stops bookings, which
    // is churn by inaction. The 7d renewal reminder covers the comms.
    autoRenew: z.coerce.boolean().default(true),
    terms: z.unknown().optional(),
    status: ContractStatusSchema.default("DRAFT"),
    // LICENSE-funded contracts can include a flat-fee BillingSubscription
    // at create time. Both fields are optional and only meaningful when
    // the BillingAccount has fundingSource=LICENSE. When provided, the
    // server creates Contract + BillingSubscription atomically in one tx
    // so the LICENSE commercial value (annual fee + cycle) is recorded.
    licenseModel: z.enum(["FLAT_FEE", "PER_SEAT"]).optional(),
    licenseFeePaise: z.coerce.number().int().min(1).optional(),
    licenseRatePerSeatPaise: z.coerce.number().int().min(1).optional(),
    licenseCycle: LicenseCycleSchema.optional(),
  })
  .superRefine(validateContractLicenseInput)
  // Mirrors the contract_effective_order CHECK so a bad range is a 400, not a 500.
  .refine((v) => !v.effectiveTo || v.effectiveTo > v.effectiveFrom, {
    message: "effectiveTo must be after effectiveFrom",
    path: ["effectiveTo"],
  });

/** `POST /api/organizations/[orgId]/contracts/[contractId]/supersede`. */
export const SupersedeContractBodySchema = z
  .object({
    reason: z.enum(["AMENDMENT", "RENEWAL"]),
    // New terms — anything omitted carries over from the old contract.
    effectiveFrom: z.coerce.date().optional(),
    effectiveTo: z.coerce.date().nullable().optional(),
    paymentTermsDays: z.coerce.number().int().min(1).max(120).optional(),
    autoRenew: z.coerce.boolean().optional(),
    rateCardId: z.string().min(1).nullable().optional(),
    // Omitted keeps the old order; null drops it.
    purchaseOrderId: z.string().min(1).nullable().optional(),
    // License overrides: when present, the carried-over
    // BillingSubscription is re-priced with these instead of the old terms.
    licenseModel: z.enum(["FLAT_FEE", "PER_SEAT"]).optional(),
    licenseCycle: z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]).optional(),
    licenseFeePaise: z.coerce.number().int().positive().optional(),
    licenseRatePerSeatPaise: z.number().int().min(1).optional(),
    licenceBillPaise: LicenceBillPaiseSchema,
  })
  .superRefine(validateContractLicenseInput);
