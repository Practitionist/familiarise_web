/**
 * The one writer of a new contract: the organisation's own route writes contracts
 * without a licence, the back office writes the licence ones.
 */
import type { BillingCycle, Prisma, SubscriptionModel } from "@prisma/client";

import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { formatAuditDate } from "@/lib/labels/org-labels";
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
    const cycleEnd = nextPeriodEnd(args.effectiveFrom, licence.cycle);
    const perSeat = licence.model === "PER_SEAT";
    await tx.billingSubscription.create({
      data: {
        contractId: contract.id,
        billingAccountId,
        model: licence.model,
        cycle: licence.cycle,
        ratePerSeatPaise: perSeat ? licence.feePaise : null,
        flatFeePaise: perSeat ? null : licence.feePaise,
        activeSeatCount: 0,
        currentCycleStart: args.effectiveFrom,
        currentCycleEnd: cycleEnd,
        nextInvoiceAt: cycleEnd,
        startsAt: args.effectiveFrom,
        endsAt: args.effectiveTo,
      },
    });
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
