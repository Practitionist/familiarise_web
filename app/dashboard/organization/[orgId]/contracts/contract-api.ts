/** What the Contracts pages read, parsed. */
import { z } from "zod";

import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";

const funding = z.enum(["PERSONAL", "LICENSE", "WALLET", "INVOICE"]);

const subscription = z.object({
  model: z.enum(["PER_SEAT", "FLAT_FEE"]),
  cycle: z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]),
  flatFeePaise: z.number().nullable(),
  ratePerSeatPaise: z.number().nullable(),
  activeSeatCount: z.number(),
  startsAt: z.string().optional(),
});

const contract = z.object({
  id: z.string(),
  status: z.enum(["DRAFT", "ACTIVE", "EXPIRED", "TERMINATED"]),
  effectiveFrom: z.string(),
  effectiveTo: z.string().nullable(),
  paymentTermsDays: z.number(),
  autoRenew: z.boolean(),
  signedAt: z.string().nullable(),
  supersededByContractId: z.string().nullish(),
  supersessionReason: z.enum(["AMENDMENT", "RENEWAL"]).nullish(),
  billingAccount: z.object({ fundingSource: funding }).nullable(),
  purchaseOrder: z
    .object({
      id: z.string(),
      poNumber: z.string(),
      remainingAmountPaise: z.number().optional(),
    })
    .nullable(),
  subscription: subscription.nullable(),
  programs: z.array(z.object({ id: z.string() })),
});

const detail = z.object({
  contract: contract.extend({ locked: z.boolean() }),
  /** Sent only to a role that reads billing. */
  invoices: z
    .array(
      z.object({
        id: z.string(),
        invoiceNumber: z.string(),
        totalPaise: z.number(),
        status: z.enum([
          "DRAFT",
          "ISSUED",
          "PAID",
          "OVERDUE",
          "VOID",
          "CANCELLED",
        ]),
        settledByCreditNote: z.boolean().default(false),
        dueDate: z.string(),
        issuedAt: z.string().nullable(),
      }),
    )
    .optional(),
  invoiceCount: z.number().optional(),
  /** What changing the fee or ending it today would invoice; sent only to who may do so. */
  licenceBill: z
    .object({
      from: z.string(),
      lastDay: z.string(),
      people: z.number().nullable(),
      totalPaise: z.number(),
    })
    .nullish(),
  blockers: z.object({
    livePlaces: z.number(),
    unpaidInvoices: z.number(),
  }),
});

export type Contract = z.output<typeof contract>;
export type ContractPage = z.output<typeof detail>;
export type LicenceBill = NonNullable<ContractPage["licenceBill"]>;
export type Funding = z.output<typeof funding>;

export const contractsKey = (orgId: string) =>
  ["org-contracts", orgId] as const;
export const contractKey = (orgId: string, contractId: string) =>
  ["org-contracts", orgId, contractId] as const;

export const fetchContracts = async (orgId: string) =>
  (
    await getJson(
      orgApi(orgId, "contracts"),
      z.object({ data: z.array(contract) }),
    )
  ).data;

export const fetchContract = (orgId: string, contractId: string) =>
  getJson(orgApi(orgId, `contracts/${contractId}`), detail);

export const fetchBillingAccount = async (orgId: string) =>
  (
    await getJson(
      orgApi(orgId, "billing-account"),
      z.object({
        billingAccount: z.object({ id: z.string(), fundingSource: funding }),
      }),
    )
  ).billingAccount;

export const fetchActivePurchaseOrders = async (orgId: string) =>
  (
    await getJson(
      orgApi(orgId, "billing-account/purchase-orders?status=ACTIVE"),
      z.object({
        data: z.array(
          z.object({
            id: z.string(),
            poNumber: z.string(),
            remainingAmountPaise: z.number(),
            validUntil: z.string().nullable(),
          }),
        ),
      }),
    )
  ).data;

/** The contracts that led to this one, the nearest first. */
export function earlierContracts(all: Contract[], id: string): Contract[] {
  const found: Contract[] = [];
  const seen = new Set([id]);
  for (let next = id; ;) {
    const previous = all.find(
      (c) => c.supersededByContractId === next && !seen.has(c.id),
    );
    if (!previous) return found;
    found.push(previous);
    seen.add(previous.id);
    next = previous.id;
  }
}
