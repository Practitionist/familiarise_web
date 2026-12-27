/**
 * PATCH /api/admin/organizations/[orgId]/billing-account
 *
 * The platform's door for what a tenant may not do itself: set an org's credit
 * limit (null = unlimited), switch it to INVOICE funding, set up its licence or
 * change the licence fee (`licence`, lib/enterprise/set-up-licence.ts).
 * ADMIN only (`invoices.manage`) on a freshly re-authenticated session, a
 * reason is required, and `withOpsAction` writes the OpsActionLog row in the
 * same transaction as the account change.
 */

import { z } from "zod";

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { recordBillingAccountUpdate } from "@/lib/enterprise/billing-account-audit";
import { setUpLicenceInTx } from "@/lib/enterprise/set-up-licence";
import {
  assertFundingSwitchable,
  lockBillingAccount,
  switchedFunding,
} from "@/lib/enterprise/funding-switch";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { assertVerifiedDomainOrThrow } from "@/lib/enterprise/governance";
import {
  AdminLicenceSchema,
  LicenceBillPaiseSchema,
} from "@/schemas/contracts";
import { RetiredCreditLimitKeySchema } from "@/schemas/organizations";

export const PATCH = withOpsAction(
  "invoices.manage",
  "billing-account.update",
  {
    creditLimitPaise: z.number().int().min(0).nullable().optional(),
    creditLimit: RetiredCreditLimitKeySchema,
    fundingSource: z.literal("INVOICE").optional(),
    licence: AdminLicenceSchema.optional(),
    licenceBillPaise: LicenceBillPaiseSchema,
    // The licence's contract as the form showed it; none when setting one up.
    expectedContractId: z.string().nullable().optional(),
  },
  {
    mode: "tx",
    run: async (tx, { params, body, actor }) => {
      // The org's audit page renders this prefix as "Platform admin".
      const actorOrgMembershipId = `__admin_stub_${actor.userId}`;
      if (body.licence) {
        if (
          body.creditLimitPaise !== undefined ||
          body.fundingSource !== undefined
        ) {
          throw new OpsRefusal(
            "ONE_CHANGE_AT_A_TIME",
            "Send the licence on its own.",
            400,
          );
        }
        const done = await setUpLicenceInTx(tx, {
          orgId: params.orgId,
          actorOrgMembershipId,
          licence: body.licence,
          licenceBillPaise: body.licenceBillPaise,
          expectedContractId: body.expectedContractId ?? null,
        });
        return {
          target: { kind: "BillingAccount", id: done.billingAccountId },
          after: {
            contractId: done.contractId,
            licenceModel: body.licence.model,
            licenceCycle: body.licence.cycle,
            feePaise: body.licence.feePaise,
          },
          response: { contractId: done.contractId },
          afterCommit: done.announce,
        };
      }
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
      const found = await tx.billingAccount.findFirst({
        where: { ownerOrgId: params.orgId },
        select: { id: true, fundingSource: true },
      });
      if (!found) {
        throw new OpsRefusal(
          "BILLING_ACCOUNT_NOT_FOUND",
          "This organization has no billing account.",
          404,
        );
      }
      if (body.fundingSource !== undefined) {
        await lockBillingAccount(tx, found.id);
      }
      const ba = await tx.billingAccount.findUniqueOrThrow({
        where: { id: found.id },
      });

      const switching =
        body.fundingSource === "INVOICE" && ba.fundingSource !== "INVOICE";
      if (switching) {
        await assertFundingSwitchable(tx, ba, "INVOICE");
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
          ...(switching && switchedFunding(ba, "INVOICE")),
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
        actorOrgMembershipId,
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
    // The expiry job locks the contract before its licence, a fee change after it.
    serializable: true,
  },
);
