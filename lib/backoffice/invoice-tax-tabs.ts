/**
 * The tabs of Invoices and tax and who is shown each. Pure: no Prisma client.
 */

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";

const INVOICE_TAX_TABS = ["b2c", "b2b", "gst-register", "tds"] as const;
export type InvoiceTaxTab = (typeof INVOICE_TAX_TABS)[number];

export const INVOICE_TAX_TAB_LABEL: Record<InvoiceTaxTab, string> = {
  b2c: "To learners",
  b2b: "To organisations",
  "gst-register": "GST register",
  tds: "TDS",
};

/**
 * The tabs a viewer is shown. The two invoice lists are the page's own grant.
 * The GST register follows the surface its download route requires. TDS
 * follows `tds.read` and `ENABLE_TDS_ADMIN_VIEW`, the flag its routes answer
 * 404 without. A hidden tab's routes refuse the viewer on their own.
 */
export function invoiceTaxTabs(
  can: (surface: BackofficeSurface) => boolean,
  options: { tdsEnabled: boolean },
): InvoiceTaxTab[] {
  const shown: Record<InvoiceTaxTab, boolean> = {
    b2c: true,
    b2b: true,
    "gst-register": can("compliance.manage"),
    tds: options.tdsEnabled && can("tds.read"),
  };
  return INVOICE_TAX_TABS.filter((tab) => shown[tab]);
}
