/**
 * POST /api/admin/organizations/[orgId]/invoices
 *
 * Platform ops raise a manual invoice for an org (the back-office composer).
 * ADMIN only (`invoices.manage`) on a freshly re-authenticated session, a
 * reason is required, and `withOpsAction` writes the OpsActionLog row in the invoice's transaction.
 * A suspended organisation is invoiced only for what its licence owes.
 */

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  createOrgInvoice,
  CreateOrgInvoiceSchema,
  notifyCreatedOrgInvoice,
} from "@/lib/payments/billing/create-org-invoice";
import { assertMayRaise } from "@/lib/payments/billing/platform-invoice-door";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { getAppUrl } from "@/lib/url";

export const POST = withOpsAction(
  "invoices.manage",
  "org-invoice.create",
  CreateOrgInvoiceSchema.shape,
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      const created = await createOrgInvoice(tx, {
        orgId: params.orgId,
        // The org's audit page renders this prefix as "Platform admin".
        actorOrgMembershipId: `__admin_stub_${actor.userId}`,
        input: body,
      });
      const { invoice } = created;
      await assertMayRaise(tx, {
        orgId: params.orgId,
        invoiceId: invoice.id,
      });
      return {
        target: { kind: "OrganizationInvoice", id: invoice.id },
        after: {
          invoiceNumber: invoice.invoiceNumber,
          status: invoice.status,
          totalPaise: invoice.totalPaise,
        },
        response: { invoice: withSettlementCurrency(invoice) },
        status: 201,
        afterCommit: () =>
          notifyCreatedOrgInvoice(getAppUrl(), params.orgId, created, body),
      };
    },
  },
  {
    stepUp: true,
    strictBody: true,
    // Retried when a licence run or another issue holds the same rows.
    serializable: true,
  },
);
