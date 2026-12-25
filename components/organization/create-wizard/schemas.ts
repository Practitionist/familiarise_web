import { z } from "zod";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import {
  ORG_DIRECTORY_TYPE_CHOICES,
  SelfServiceFundingSourceSchema,
} from "@/lib/labels/org-labels";
import {
  RegisteredAddressFormSchema,
  registeredAddressBody,
  registeredAddressIssue,
} from "@/schemas/registered-address";

export const orgInfoSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
  billingEmail: z.string().email("Must be a valid email"),
  description: z.string().max(2000),
  industry: z.string(),
  sizeBucket: z.string(),
  directoryType: z.enum(ORG_DIRECTORY_TYPE_CHOICES).optional(),
  website: z.string(),
  // Capability booleans replace the old `kind` enum. Submit validates
  // that at least one is true — an org that neither sponsors nor hosts
  // has no purpose to exist.
  canSponsor: z.boolean(),
  canHost: z.boolean(),
});

export const billingSchema = z.object({
  fundingSource: SelfServiceFundingSourceSchema,
  // paymentTermsDays is only meaningful when fundingSource = INVOICE.
  // We accept it in all cases so the form can retain the value if the
  // user flips back and forth across funding sources.
  paymentTermsDays: z.coerce.number<number>().int().min(1).max(120),
  // The org is invoiced B2B, so its GST state picks the tax head.
  gstStateCode: z.string().regex(/^\d{2}$/, "Choose your GST state"),
  // Optional here; the first invoice needs it. Once started, it must be whole.
  registeredAddress: RegisteredAddressFormSchema.superRefine((form, ctx) => {
    const issue = registeredAddressBody(form)
      ? registeredAddressIssue(form)
      : null;
    if (issue) {
      ctx.addIssue({ code: "custom", message: humanizeOrgError(issue) });
    }
  }),
});

// Basis points (integers summing to 10000) replace float percentages.
// Integer math keeps rounding deterministic across high-volume settlements
// and removes the need to chase drift between `SUM(splits) - grossAmount`.
export const revenueRatesSchema = z
  .object({
    // The server refuses a platform share below the default card (10%).
    platformBps: z.coerce
      .number<number>()
      .int()
      .min(1000, "Platform commission is at least 10%")
      .max(10000),
    orgBps: z.coerce.number<number>().int().min(0).max(10000),
    expertBps: z.coerce.number<number>().int().min(0).max(10000),
  })
  .refine((d) => d.platformBps + d.orgBps + d.expertBps === 10000, {
    message: "Basis points must sum to exactly 10000 (100%)",
  });

export type OrgInfoFormData = z.infer<typeof orgInfoSchema>;
export type BillingFormData = z.infer<typeof billingSchema>;
export type RevenueRatesFormData = z.infer<typeof revenueRatesSchema>;
