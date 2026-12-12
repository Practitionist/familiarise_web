/**
 * PATCH /api/admin/organizations/[orgId]/billing-account
 *
 * The platform's credit door: sets an org's credit limit (null = unlimited)
 * and switches it to INVOICE funding, which a tenant may not do itself.
 * ADMIN only (`invoices.manage`) on a freshly re-authenticated session, a
 * reason is required, and `withOpsAction` writes the OpsActionLog row in the
 * same transaction as the account change.
 */

import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { creditLimitRaisePaise } from "@/lib/backoffice/ops-proposal-amounts";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { assertWalletFundingSwitchable } from "@/lib/api/organizations/wallet";
import { recordBillingAccountUpdate } from "@/lib/enterprise/billing-account-audit";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { assertVerifiedDomainOrThrow } from "@/lib/enterprise/governance";
import { RetiredCreditLimitKeySchema } from "@/schemas/organizations";

export const PATCH = withOpsAction(
  "invoices.manage",
  "billing-account.update",
  {
    creditLimitPaise: z.number().int().min(0).nullable().optional(),
    creditLimit: RetiredCreditLimitKeySchema,
    fundingSource: z.literal("INVOICE").optional(),
  },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      if (
        body.creditLimitPaise === undefined &&
        body.fundingSource === undefined
      ) {
        throw new OpsRefusal(
          "NOTHING_TO_CHANGE",
          "Set a credit limit or switch the funding source.",
          400,
        );
      }
      const ba = await tx.billingAccount.findFirst({
        where: { ownerOrgId: params.orgId },
      });
      if (!ba) {
        throw new OpsRefusal(
          "BILLING_ACCOUNT_NOT_FOUND",
          "This organization has no billing account.",
          404,
        );
      }

      const switching =
        body.fundingSource === "INVOICE" && ba.fundingSource !== "INVOICE";
      if (switching) {
        if (ba.fundingSource === "WALLET" && (ba.walletBalancePaise ?? 0) > 0) {
          throw new OpsRefusal(
            "WALLET_BALANCE_NOT_EMPTY",
            "Cannot switch funding source with a non-zero wallet balance. Drain or refund the wallet first.",
          );
        }
        if (ba.fundingSource === "WALLET") {
          await assertWalletFundingSwitchable(tx, ba.id);
        }
        await assertVerifiedDomainOrThrow(tx, params.orgId, "INVOICE_FUNDING");
      }

      // CAS on the values read, so a wallet credit committed after the read is never nulled.
      const cas = await tx.billingAccount.updateMany({
        where: {
          id: ba.id,
          fundingSource: ba.fundingSource,
          walletBalancePaise: ba.walletBalancePaise,
          creditLimitPaise: ba.creditLimitPaise,
        },
        data: {
          ...(switching && {
            fundingSource: "INVOICE",
            walletBalancePaise: null,
          }),
          ...(body.creditLimitPaise !== undefined && {
            creditLimitPaise: body.creditLimitPaise,
          }),
        },
      });
      if (cas.count !== 1) {
        throw new OpsRefusal(
          "BILLING_ACCOUNT_CONFLICT",
          "The billing account changed while this ran. Reload and retry.",
        );
      }
      const next = await tx.billingAccount.findUniqueOrThrow({
        where: { id: ba.id },
      });
      await recordBillingAccountUpdate(tx, {
        organizationId: params.orgId,
        // The org's audit page renders this prefix as "Platform admin".
        actorOrgMembershipId: `__admin_stub_${actor.userId}`,
        before: ba,
        after: next,
      });

      return {
        target: { kind: "BillingAccount", id: ba.id },
        before: {
          fundingSource: ba.fundingSource,
          creditLimitPaise: ba.creditLimitPaise,
        },
        after: {
          fundingSource: next.fundingSource,
          creditLimitPaise: next.creditLimitPaise,
        },
        response: { billingAccount: withSettlementCurrency(next) },
      };
    },
  },
  {
    stepUp: true,
    // A proposal held under the old key replays its limit; null (unlimited) and absence carry over.
    renamedBodyKeys: { creditLimit: "creditLimitPaise" },
    secondApprover: {
      route: "/api/admin/organizations/[orgId]/billing-account",
      target: ({ params }) => ({ kind: "Organization", id: params.orgId }),
      amountPaise: (body, { params }) =>
        creditLimitRaisePaise(params.orgId, body),
    },
  },
);
