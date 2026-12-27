/** What the Purchase orders tab reads and sends; every amount is in paise and each date a calendar day. */
import { z } from "zod";

import {
  getJson,
  orgApi,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import type { Tone } from "@/lib/ui/tone";

const purchaseOrder = z.object({
  id: z.string(),
  poNumber: z.string(),
  poDate: z.string(),
  validUntil: z.string().nullable(),
  totalAmountPaise: z.number(),
  remainingAmountPaise: z.number(),
  status: z.enum(["ACTIVE", "CLOSED", "CANCELLED"]),
  uploadedDocUrl: z.string().nullable(),
  _count: z.object({ invoices: z.number(), contracts: z.number() }),
});
export type PurchaseOrder = z.output<typeof purchaseOrder>;

export const purchaseOrdersKey = (orgId: string) =>
  ["org-purchase-orders", orgId] as const;

const path = (orgId: string, rest = "") =>
  orgApi(orgId, `billing-account/purchase-orders${rest}`);

export const fetchPurchaseOrders = async (orgId: string) =>
  (await getJson(path(orgId), z.object({ data: z.array(purchaseOrder) }))).data;

export const createPurchaseOrder = (
  orgId: string,
  body: Record<string, unknown>,
) => sendJson(path(orgId), "POST", body);

export const patchPurchaseOrder = (
  orgId: string,
  poId: string,
  body: Record<string, unknown>,
) => sendJson(path(orgId, `/${poId}`), "PATCH", body);

export const deletePurchaseOrder = (orgId: string, poId: string) =>
  sendJson(path(orgId, `/${poId}`), "DELETE");

export type PoState = "use" | "spent" | "expired" | "closed" | "cancelled";

/** Whether invoices can still draw on it, which its stored status alone doesn't say. */
export function poState(po: PurchaseOrder, today: string): PoState {
  if (po.status === "CANCELLED") return "cancelled";
  if (po.status === "CLOSED") return "closed";
  if (po.validUntil && po.validUntil.slice(0, 10) < today) return "expired";
  return po.remainingAmountPaise <= 0 ? "spent" : "use";
}

export const PO_STATE: Record<PoState, { label: string; tone: Tone }> = {
  use: { label: "In use", tone: "success" },
  spent: { label: "Used up", tone: "neutral" },
  expired: { label: "Out of date", tone: "caution" },
  closed: { label: "Closed", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};
