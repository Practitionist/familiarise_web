/**
 * The one writer of a new contract: the organisation's own route writes contracts
 * without a licence, the back office writes the licence ones.
 */
import type { BillingCycle, Prisma, SubscriptionModel } from "@prisma/client";

import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { formatAuditDate } from "@/lib/labels/org-labels";
import {
  licenceTermsAsRead,
  type LicenceTerms,
} from "@/lib/payments/billing/licence-invoice";
import type { Tx } from "@/lib/prisma";

export interface NewLicence {
  model: SubscriptionModel;
  cycle: BillingCycle;
  /** Each period's fee before tax: flat, or for each person. */
  feePaise: number;
}

export async function createContractInTx(
  tx: Tx,
  args: {
    organizationId: string;
    actorOrgMembershipId: string;
    billingAccountId: string;
    purchaseOrderId: string | null;
    status: Prisma.ContractUncheckedCreateInput["status"];
    effectiveFrom: Date;
    effectiveTo: Date | null;
    paymentTermsDays: number;
    autoRenew: boolean;
    licence?: NewLicence;
    /** The account's row of a licence that is over, which the new one takes. */
    reuses?: LicenceTerms & { id: string };
  },
) {
  const { organizationId, billingAccountId, licence } = args;
  const signedAt = args.status === "ACTIVE" ? new Date() : undefined;
  const contract = await tx.contract.create({
    data: {
      organizationId,
      billingAccountId,
      purchaseOrderId: args.purchaseOrderId,
      status: args.status,
      ...(signedAt && { signedAt }),
      effectiveFrom: args.effectiveFrom,
      effectiveTo: args.effectiveTo,
      paymentTermsDays: args.paymentTermsDays,
      autoRenew: args.autoRenew,
    },
  });

  if (licence) {
    await writeSubscription(tx, contract.id, licence, args);
  }

  await tx.orgAuditLog.create({
    data: {
      organizationId,
      actorOrgMembershipId: args.actorOrgMembershipId,
      category: "CONTRACT",
      action: AUDIT_ACTIONS.CONTRACT.CONTRACT_CREATED,
      description: `Contract created, effective from ${formatAuditDate(args.effectiveFrom)}`,
      details: {
        contractId: contract.id,
        billingAccountId,
        paymentTermsDays: args.paymentTermsDays,
        ...(licence && {
          licenseModel: licence.model,
          licenseCycle: licence.cycle,
          ...(licence.model === "PER_SEAT"
            ? { licenseRatePerSeatPaise: licence.feePaise }
            : { licenseFeePaise: licence.feePaise }),
        }),
      },
    },
  });

  if (args.status === "ACTIVE") {
    await dispatchWebhookEvent({
      prisma: tx,
      organizationId,
      eventType: "contract.signed",
      payload: {
        contractId: contract.id,
        billingAccountId,
        status: contract.status,
        signedAt: (contract.signedAt ?? signedAt ?? new Date()).toISOString(),
        effectiveFrom: args.effectiveFrom.toISOString(),
        effectiveTo: args.effectiveTo?.toISOString() ?? null,
        supersededContractId: null,
        reason: null,
      },
    });
  }

  return contract;
}

/**
 * The licence's clock starts with the contract and counts nobody yet. A billing
 * account has one row, so one whose licence is over is taken over, by
 * compare-and-set on it as read.
 */
async function writeSubscription(
  tx: Tx,
  contractId: string,
  licence: NewLicence,
  term: {
    billingAccountId: string;
    effectiveFrom: Date;
    effectiveTo: Date | null;
    reuses?: LicenceTerms & { id: string };
  },
): Promise<void> {
  const { billingAccountId, effectiveFrom, effectiveTo, reuses } = term;
  const cycleEnd = nextPeriodEnd(effectiveFrom, licence.cycle);
  const perSeat = licence.model === "PER_SEAT";
  const terms = {
    contractId,
    model: licence.model,
    cycle: licence.cycle,
    ratePerSeatPaise: perSeat ? licence.feePaise : null,
    flatFeePaise: perSeat ? null : licence.feePaise,
    activeSeatCount: 0,
    currentCycleStart: effectiveFrom,
    currentCycleEnd: cycleEnd,
    nextInvoiceAt: cycleEnd,
    startsAt: effectiveFrom,
    endsAt: effectiveTo,
    renewalReminderSentAt: null,
  };
  if (!reuses) {
    await tx.billingSubscription.create({
      data: { billingAccountId, ...terms },
    });
    return;
  }
  const claimed = await tx.billingSubscription.updateMany({
    where: {
      id: reuses.id,
      ...licenceTermsAsRead(reuses),
      contract: { status: { in: ["EXPIRED", "TERMINATED"] } },
    },
    data: terms,
  });
  if (claimed.count !== 1) {
    throw new OpsRefusal(
      "BILLING_ACCOUNT_CONFLICT",
      "The licence changed while this ran. Reload and retry.",
    );
  }
}
