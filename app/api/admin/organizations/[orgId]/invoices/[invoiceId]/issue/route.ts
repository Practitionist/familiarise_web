/**
 * POST /api/admin/organizations/[orgId]/invoices/[invoiceId]/issue
 *
 * The platform issues a DRAFT invoice, naming the purchase order it draws on
 * when the org requires one (a rollup or subscription invoice no PO covered).
 * A suspended organisation is sent only a draft of licence days that are over.
 * ADMIN only (`invoices.manage`), step-up, reason, one OpsActionLog row in the tx.
 */

import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  issueDraftOrgInvoice,
  notifyIssuedOrgInvoice,
} from "@/lib/payments/billing/create-org-invoice";
import { assertMayIssue } from "@/lib/payments/billing/platform-invoice-door";
import { getAppUrl } from "@/lib/url";

export const POST = withOpsAction(
  "invoices.manage",
  "org-invoice.issue-draft",
  { purchaseOrderId: z.string().min(1).nullable().default(null) },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      const issued = await issueDraftOrgInvoice(tx, {
        orgId: params.orgId,
        invoiceId: params.invoiceId,
        purchaseOrderId: body.purchaseOrderId,
        actorOrgMembershipId: `__admin_stub_${actor.userId}`,
      });
      await assertMayIssue(tx, {
        orgId: params.orgId,
        invoiceId: issued.invoiceId,
      });
      return {
        target: { kind: "OrganizationInvoice", id: issued.invoiceId },
        before: { status: "DRAFT" },
        after: {
          status: issued.credit.settled ? "PAID" : "ISSUED",
          purchaseOrderId: issued.purchaseOrderId,
          dueDate: issued.dueDate.toISOString(),
        },
        response: {
          invoiceId: issued.invoiceId,
          creditPaise: issued.credit.creditPaise,
          toPayPaise: issued.credit.toPayPaise,
          purchaseOrderId: issued.purchaseOrderId,
          dueDate: issued.dueDate.toISOString(),
        },
        afterCommit: () =>
          notifyIssuedOrgInvoice(getAppUrl(), params.orgId, issued),
      };
    },
  },
  {
    stepUp: true,
    // A refund landing while the draft is checked must not commit beside its issue.
    serializable: true,
  },
);
