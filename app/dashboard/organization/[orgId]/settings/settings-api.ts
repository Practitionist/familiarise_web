/** The organisation's record as its settings pages read and save it. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { orgDetailsQueryKey } from "@/lib/api/organizations/org-details";
import {
  getJson,
  orgApi,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";

const taxInfo = z.object({
  gstin: z.string().nullable(),
  gstStateCode: z.string().nullable(),
  gstRegStatus: z.enum(["REGULAR", "COMPOSITION", "UNREGISTERED"]),
  panLast4: z.string().nullable(),
  registeredAddressLine1: z.string().nullable(),
  registeredAddressLine2: z.string().nullable(),
  registeredCity: z.string().nullable(),
  registeredRegion: z.string().nullable(),
  registeredPostalCode: z.string().nullable(),
  registeredCountryCode: z.string().nullable(),
});
export type TaxInfo = z.output<typeof taxInfo>;

const settingsSchema = z.object({
  organization: z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
  }),
  profile: z.object({
    status: z.string(),
    /** Echoed back on save, so two people never overwrite each other unseen. */
    version: z.number(),
    canSponsor: z.boolean(),
    canHost: z.boolean(),
    requiresPO: z.boolean(),
    isPublic: z.boolean(),
    dataResidencyRegion: z.string(),
    description: z.string().nullable(),
    industry: z.string().nullable(),
    website: z.string().nullable(),
    directoryType: z.string().nullable(),
    sizeBucket: z.string().nullish(),
    supportContactEmail: z.string().nullish(),
    escalationContactEmail: z.string().nullish(),
    billingEmail: z.string().nullable(),
    paymentTermsDays: z.number(),
    streamRecordingRetentionDays: z.number().nullable(),
    verificationReason: z.string().nullish(),
    verificationRejectedAt: z.string().nullish(),
    billingAccount: z
      .object({
        fundingSource: z.enum(["PERSONAL", "WALLET", "INVOICE", "LICENSE"]),
        creditLimitPaise: z.number().nullable(),
      })
      .nullable(),
    taxInfo: taxInfo.nullable(),
    msmeInfo: z
      .object({
        msmeStatus: z.enum(["NONE", "MICRO", "SMALL", "MEDIUM"]),
        msmeWrittenAgreementOnFile: z.boolean(),
      })
      .nullable(),
  }),
});
export type OrgSettings = z.output<typeof settingsSchema>;

export const settingsKey = (orgId: string) => ["org-settings", orgId] as const;

export const fetchSettings = (orgId: string): Promise<OrgSettings> =>
  getJson(orgApi(orgId, "settings"), settingsSchema);

export const useSettings = (orgId: string, enabled = true) =>
  useQuery({
    queryKey: settingsKey(orgId),
    queryFn: () => fetchSettings(orgId),
    enabled,
  });

/** Saves the named fields; the version read with them refuses a stale page. */
export function useSaveSettings(orgId: string, version: number | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (fields: Record<string, unknown>) =>
      sendJson(orgApi(orgId, "settings"), "PATCH", {
        ...fields,
        expectedVersion: version,
      }),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: settingsKey(orgId) }),
        queryClient.invalidateQueries({ queryKey: orgDetailsQueryKey(orgId) }),
        queryClient.invalidateQueries({ queryKey: ["org-billing", orgId] }),
      ]),
  });
}

/** Whether an invoice can't be issued yet for want of the organisation's address. */
export function addressMissing({ profile }: OrgSettings): boolean {
  const tax = profile.taxInfo;
  const inIndia = profile.dataResidencyRegion === "IN";
  if (!tax?.registeredAddressLine1 || !tax.registeredCity) return true;
  if ((tax.registeredCountryCode === "IN") !== inIndia) return true;
  return inIndia && !(tax.registeredPostalCode && tax.gstStateCode);
}
