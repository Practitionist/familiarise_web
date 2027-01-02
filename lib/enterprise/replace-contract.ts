/**
 * Replaces an ACTIVE contract with a successor on new terms, in the caller's
 * transaction: an organisation's own change or renewal, and the back office's
 * change of a licence fee. The `supersededByContractId @unique` is the
 * double-run backstop.
 *
 * Invoices keep their old contractId. When the licence period running now does
 * not carry on, the days used are invoiced first, on the old contract
 * (lib/payments/billing/used-licence.ts).
 */
import * as Sentry from "@sentry/nextjs";
import type { z } from "zod";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { istDayOfMonth } from "@/lib/compliance/ist-period";
import { renewedEnd, renewedStart } from "@/lib/enterprise/contract-term";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";
import {
  licencePeriodCarriesOn,
  licenceSetByUs,
  sameLicenceFee,
  type LicenceFeeTerms,
} from "@/lib/enterprise/licence-period";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { rollupOrgInvoiceAccruals } from "@/lib/payments/billing/invoice-rollup";
import { unexpiredPurchaseOrder } from "@/lib/payments/billing/purchase-order-draw";
import {
  licenceBillChanged,
  licenceUsedUntil,
  reportHeldLicenceInvoice,
  settleUsedLicence,
  type SettledLicence,
} from "@/lib/payments/billing/used-licence";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { StagedRecipientEmail as StagedEmail } from "@/lib/email/send-to-recipients";
import { MONEY_EMAIL_TYPES } from "@/lib/email/senders/money";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgContractAndSeatEmail,
} from "@/lib/email/senders/onboarding";
import type { StagedTrigger } from "@/lib/novu";
import { notifyOrgContractStatusChanged } from "@/lib/novu/org-workflows";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import type { Tx } from "@/lib/prisma";
import { getAppUrl } from "@/lib/url";
import { CONTRACT_SUPERSESSION_REASON_LABEL } from "@/lib/labels/org-labels";
import type { SupersedeContractBodySchema } from "@/schemas/contracts";

type SupersedeBody = z.infer<typeof SupersedeContractBodySchema>;

function resolveEffectiveWindow(
  old: { effectiveFrom: Date; effectiveTo: Date | null },
  body: SupersedeBody,
  replaced: { effectiveFrom: Date; effectiveTo: Date | null } | null,
  licenceStartsAt: Date | null,
  now: Date,
): { effectiveFrom: Date; effectiveTo: Date | null } {
  // The old contract closes now, so the successor may not wait to start.
  if (body.effectiveFrom && body.effectiveFrom > now) {
    throw new OpsRefusal(
      "FUTURE_START",
      "The new contract must start today or earlier, so that bookings carry on without a break.",
      400,
    );
  }
  // A contract that already ran out is carried on from the day it ended.
  const lapsedAt =
    body.reason === "RENEWAL" && old.effectiveTo && old.effectiveTo < now
      ? old.effectiveTo
      : null;
  const effectiveFrom = body.effectiveFrom ?? lapsedAt ?? now;

  // A renewal adds one term after the old end; an amendment keeps the old end.
  let defaultTo = old.effectiveTo;
  if (body.reason === "RENEWAL" && old.effectiveTo) {
    defaultTo = renewedEnd(
      { effectiveFrom: old.effectiveFrom, effectiveTo: old.effectiveTo },
      replaced,
      licenceStartsAt,
    );
  }
  const effectiveTo =
    body.effectiveTo !== undefined ? body.effectiveTo : defaultTo;

  if (
    effectiveTo !== null &&
    effectiveTo.getTime() <= effectiveFrom.getTime()
  ) {
    throw new OpsRefusal(
      "INVALID_EFFECTIVE_WINDOW",
      "effectiveTo must be strictly after effectiveFrom",
      400,
    );
  }

  return { effectiveFrom, effectiveTo };
}

function resolveNextSubscriptionModel(
  body: SupersedeBody,
  oldModel: LicenceFeeTerms["model"],
): "FLAT_FEE" | "PER_SEAT" {
  if (body.licenseModel !== undefined) {
    return body.licenseModel;
  }
  if (body.licenseRatePerSeatPaise !== undefined) {
    return "PER_SEAT";
  }
  if (body.licenseFeePaise !== undefined) {
    return "FLAT_FEE";
  }
  return oldModel;
}

function repricedFee(
  old: LicenceFeeTerms,
  body: SupersedeBody,
): LicenceFeeTerms {
  const model = resolveNextSubscriptionModel(body, old.model);
  const perSeat = model === "PER_SEAT";
  return {
    model,
    cycle: body.licenseCycle ?? old.cycle,
    flatFeePaise: perSeat ? null : (body.licenseFeePaise ?? old.flatFeePaise),
    ratePerSeatPaise: perSeat
      ? (body.licenseRatePerSeatPaise ?? old.ratePerSeatPaise)
      : null,
  };
}

export interface ReplacedContract {
  successor: { id: string };
  settled: SettledLicence | null;
  bells: StagedTrigger[];
  emails: StagedEmail[];
}

export async function replaceContractInTx(
  tx: Tx,
  args: {
    orgId: string;
    contractId: string;
    body: SupersedeBody;
    actorOrgMembershipId: string;
    org: { name: string; requiresPO: boolean };
    /** True only for the platform: an organisation keeps the fee it has. */
    setsLicenceFee: boolean;
  },
) {
  const { orgId, contractId, body, actorOrgMembershipId, org } = args;
  let stagedBells: StagedTrigger[] = [];
  let stagedEmails: StagedEmail[] = [];
  const old = await tx.contract.findFirst({
    where: { id: contractId, organizationId: orgId },
  });
  if (!old) {
    throw new OpsRefusal("CONTRACT_NOT_FOUND", "Contract not found", 404);
  }
  if (old.status !== "ACTIVE") {
    throw new OpsRefusal(
      "CONTRACT_NOT_ACTIVE",
      "Only an ACTIVE contract can be superseded",
      409,
    );
  }
  if (old.supersededByContractId) {
    throw new OpsRefusal(
      "CONTRACT_ALREADY_SUPERSEDED",
      "Contract already superseded",
      409,
    );
  }

  if (body.rateCardId !== undefined && body.rateCardId !== null) {
    const validCard = await tx.rateCard.findFirst({
      where: { id: body.rateCardId, ownerOrgId: orgId },
      select: { id: true },
    });
    if (!validCard) {
      throw new OpsRefusal(
        "INVALID_RATE_CARD",
        "RateCard does not belong to this organization",
        400,
      );
    }
  }

  const now = new Date();
  const purchaseOrderId =
    body.purchaseOrderId !== undefined
      ? body.purchaseOrderId
      : old.purchaseOrderId;
  const isLive = async (id: string) =>
    (await tx.purchaseOrder.count({
      where: {
        id,
        organizationId: orgId,
        status: "ACTIVE",
        ...unexpiredPurchaseOrder(now),
      },
    })) > 0;
  // A newly chosen order passes the checks a new contract's does.
  if (purchaseOrderId && purchaseOrderId !== old.purchaseOrderId) {
    const po = await tx.purchaseOrder.findUnique({
      where: { id: purchaseOrderId },
      select: { organizationId: true },
    });
    if (po?.organizationId !== orgId) {
      throw new OpsRefusal(
        "PO_FOREIGN",
        "PurchaseOrder does not belong to this organization",
        400,
      );
    }
    if (!(await isLive(purchaseOrderId))) {
      throw new OpsRefusal(
        "PO_NOT_ACTIVE",
        "That purchase order is closed or has expired.",
        409,
      );
    }
  }
  // Supersede signs the successor, so it needs the same live PO a signing does.
  if (org.requiresPO && !(purchaseOrderId && (await isLive(purchaseOrderId)))) {
    throw new OpsRefusal(
      "PO_REQUIRED",
      "This organisation needs an active purchase order on every signed contract. Attach an active purchase order and try again.",
      409,
    );
  }

  const replaced =
    body.reason === "RENEWAL"
      ? await tx.contract.findUnique({
          where: { supersededByContractId: old.id },
          select: {
            effectiveFrom: true,
            effectiveTo: true,
            supersessionReason: true,
          },
        })
      : null;
  const oldSubscription = await tx.billingSubscription.findUnique({
    where: { contractId: old.id },
  });
  const { effectiveFrom, effectiveTo } = resolveEffectiveWindow(
    old,
    body,
    replaced?.supersessionReason === "RENEWAL" ? replaced : null,
    oldSubscription?.startsAt ?? null,
    now,
  );

  const hasLicenseOverride =
    body.licenseModel !== undefined ||
    body.licenseCycle !== undefined ||
    body.licenseFeePaise !== undefined ||
    body.licenseRatePerSeatPaise !== undefined;

  // An organisation keeps the fee, model and cycle it has, and can't add one.
  if (
    !args.setsLicenceFee &&
    hasLicenseOverride &&
    !(
      oldSubscription &&
      sameLicenceFee(oldSubscription, repricedFee(oldSubscription, body))
    )
  ) {
    throw licenceSetByUs();
  }
  if (!oldSubscription && hasLicenseOverride) {
    throw new OpsRefusal(
      "NO_SUBSCRIPTION_TO_REPRICE",
      "Cannot re-price license on a contract without an existing subscription",
      409,
    );
  }

  const nextFee = oldSubscription && repricedFee(oldSubscription, body);
  let nextPeriod: SettledLicence | null = null;
  if (oldSubscription && nextFee) {
    const carriesOn = licencePeriodCarriesOn({
      reason: body.reason,
      inTerm: old.effectiveTo === null || old.effectiveTo > now,
      was: oldSubscription,
      next: nextFee,
    });
    if (!carriesOn) {
      nextPeriod = await settleUsedLicence(tx, {
        organizationId: orgId,
        actorOrgMembershipId,
        sub: oldSubscription,
        paymentTermsDays: old.paymentTermsDays,
        until: licenceUsedUntil(effectiveFrom, old.effectiveTo),
        nextStart: effectiveFrom,
        ends: false,
        expectedTotalPaise: body.licenceBillPaise,
      });
    } else if (body.licenceBillPaise) {
      throw licenceBillChanged(null);
    }
  }

  // Insert successor as DRAFT first so `contract_one_active_per_billing_account_idx`
  // (`WHERE status = 'ACTIVE'`) is never violated while `old` is still ACTIVE.
  const draftSuccessor = await tx.contract.create({
    data: {
      organizationId: old.organizationId,
      billingAccountId: old.billingAccountId,
      purchaseOrderId,
      status: "DRAFT",
      // The supersede action is the signing event for the new terms.
      signedAt: now,
      effectiveFrom,
      effectiveTo,
      paymentTermsDays: body.paymentTermsDays ?? old.paymentTermsDays,
      autoRenew: body.autoRenew ?? old.autoRenew,
      rateCardId:
        body.rateCardId !== undefined ? body.rateCardId : old.rateCardId,
    },
  });

  // The old contract is claimed by compare-and-set before programs move and
  // before the successor becomes ACTIVE.
  const claimedOld = await tx.contract.updateMany({
    where: {
      id: old.id,
      status: "ACTIVE",
      supersededByContractId: null,
    },
    data: {
      // AMENDMENT replaces a live term → TERMINATED; RENEWAL closes a
      // completed term → EXPIRED.
      status: body.reason === "AMENDMENT" ? "TERMINATED" : "EXPIRED",
      supersededByContractId: draftSuccessor.id,
      supersededAt: now,
      supersessionReason: body.reason,
    },
  });
  if (claimedOld.count === 0) {
    throw new OpsRefusal(
      "CONTRACT_ALREADY_SUPERSEDED",
      "Contract already superseded by a concurrent request",
      409,
    );
  }

  const successor = await tx.contract.update({
    where: { id: draftSuccessor.id },
    data: { status: "ACTIVE" },
  });

  // Re-point programs so entitlements continue under the new terms — and
  // so the cycle engine (which requires an ACTIVE contract) keeps rolling
  // their assignments. Invoices stay on the old contract.
  await tx.program.updateMany({
    where: { contractId: old.id },
    data: { contractId: successor.id },
  });

  // The subscription is 1:1 with the contract and the billing account, so it
  // moves to the successor. A period that carries on keeps its clock.
  if (oldSubscription && nextFee) {
    const start = nextPeriod?.nextStart;
    const startsAt =
      body.reason === "RENEWAL"
        ? renewedStart(oldSubscription.startsAt, effectiveFrom)
        : effectiveFrom;
    const end =
      start && nextPeriodEnd(start, nextFee.cycle, istDayOfMonth(startsAt));
    await tx.billingSubscription.update({
      where: { id: oldSubscription.id },
      data: {
        contractId: successor.id,
        ...nextFee,
        endsAt: effectiveTo,
        renewalReminderSentAt: null,
        ...(start && {
          currentCycleStart: start,
          currentCycleEnd: end,
          nextInvoiceAt: end,
          startsAt,
        }),
      },
    });
  }

  await tx.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorOrgMembershipId,
      category: "CONTRACT",
      action: AUDIT_ACTIONS.CONTRACT.CONTRACT_SUPERSEDED,
      description: `Contract superseded by a new contract (${CONTRACT_SUPERSESSION_REASON_LABEL[body.reason]})`,
      details: {
        contractId: old.id,
        successorContractId: successor.id,
        reason: body.reason,
        effectiveFrom: effectiveFrom.toISOString(),
        effectiveTo: effectiveTo?.toISOString() ?? null,
      },
    },
  });

  await dispatchWebhookEvent({
    prisma: tx,
    organizationId: orgId,
    eventType: "contract.signed",
    payload: {
      contractId: successor.id,
      billingAccountId: old.billingAccountId,
      status: "ACTIVE",
      signedAt: now.toISOString(),
      effectiveFrom: effectiveFrom.toISOString(),
      effectiveTo: effectiveTo?.toISOString() ?? null,
      supersededContractId: old.id,
      reason: body.reason,
    },
  });

  const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}/contracts/${successor.id}`;
  const kind =
    body.reason === "RENEWAL" ? "CONTRACT_RENEWED" : "CONTRACT_ACTIVATED";
  const effectiveDateVal = successor.effectiveFrom ?? new Date();
  const operatorRows = tx.orgMembership?.findMany
    ? await tx.orgMembership.findMany({
        where: {
          organizationId: orgId,
          status: "ACTIVE",
          role: { in: ["OWNER", "MAINTAINER"] },
        },
        select: { userId: true },
      })
    : [];
  stagedBells =
    (await notifyOrgContractStatusChanged(
      orgId,
      {
        orgName: org.name,
        status: body.reason === "RENEWAL" ? "RENEWED" : "ACTIVE",
        effectiveDate: effectiveDateVal.toISOString(),
        dashboardUrl,
      },
      { tx },
    )) ?? [];
  stagedEmails =
    (await stageOrgContractAndSeatEmail(tx, {
      recipientUserIds: operatorRows.map((r) => r.userId),
      entityId: successor.id,
      kind,
      orgName: org.name,
      effectiveDate: effectiveDateVal,
      dashboardUrl,
    })) ?? [];

  return {
    successor,
    settled: nextPeriod,
    bells: stagedBells,
    emails: stagedEmails,
  };
}

/** After commit: the notices, a held draft, and an amendment's accrued bookings. */
export async function announceReplacedContract(
  orgId: string,
  reason: SupersedeBody["reason"],
  replaced: ReplacedContract,
): Promise<void> {
  const { settled } = replaced;
  try {
    await flushNotificationsAfter(
      {
        bells: [...replaced.bells, ...(settled?.bells ?? [])],
        emails: [
          {
            rows: replaced.emails,
            emailType: ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
            budgetMs: EMAIL_BUDGET_MS.REQUEST,
          },
          {
            rows: settled?.emails ?? [],
            emailType: MONEY_EMAIL_TYPES.ORG_BILLING_RECEIPT,
            budgetMs: EMAIL_BUDGET_MS.REQUEST,
          },
        ],
      },
      "org.contract.superseded",
    );
  } catch (notifyErr) {
    console.error("[org.contract.superseded] notify failed:", notifyErr);
  }
  await reportHeldLicenceInvoice(orgId, settled?.invoice ?? null);

  if (reason === "AMENDMENT") {
    try {
      await rollupOrgInvoiceAccruals({
        organizationId: orgId,
        issueImmediately: true,
      });
    } catch (rollupErr) {
      Sentry.captureException(
        rollupErr instanceof Error ? rollupErr : new Error(String(rollupErr)),
        {
          tags: {
            subsystem: "enterprise",
            step: "amendment_invoice_rollup",
          },
        },
      );
    }
  }
}
