/**
 * POST /api/organizations/[orgId]/contracts/[contractId]/supersede
 *
 * #779 §A — contracts are immutable once in use (terms lock at signing); the
 * only way to change them is to SUPERSEDE: mint a successor with the new terms,
 * re-point the programs, and retire the old row with the chain recorded.
 *   AMENDMENT — mid-term change: successor starts now, old → TERMINATED.
 *   RENEWAL   — term rollover:   successor starts at old effectiveTo (same
 *               duration by default), old → EXPIRED. Mirrors the auto-renew
 *               cron (jobs/contracts/auto-renew-contracts.ts) for the manual path.
 * Invoices keep their old contractId — the money trail stays on the term that
 * billed them. The `supersededByContractId @unique` is the double-run backstop.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { validateContractLicenseInput } from "@/lib/enterprise/contract-license-validation";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { rollupOrgInvoiceAccruals } from "@/lib/payments/billing/invoice-rollup";
import { unexpiredPurchaseOrder } from "@/lib/payments/billing/purchase-order-draw";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { StagedRecipientEmail as StagedEmail } from "@/lib/email/send-to-recipients";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgContractAndSeatEmail,
} from "@/lib/email/senders/onboarding";
import type { StagedTrigger } from "@/lib/novu";
import { notifyOrgContractStatusChanged } from "@/lib/novu/org-workflows";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { getAppUrl } from "@/lib/url";
import { CONTRACT_SUPERSESSION_REASON_LABEL } from "@/lib/labels/org-labels";

const BodySchema = z
  .object({
    reason: z.enum(["AMENDMENT", "RENEWAL"]),
    // New terms — anything omitted carries over from the old contract.
    effectiveFrom: z.coerce.date().optional(),
    effectiveTo: z.coerce.date().nullable().optional(),
    paymentTermsDays: z.coerce.number().int().min(1).max(120).optional(),
    autoRenew: z.coerce.boolean().optional(),
    rateCardId: z.string().min(1).nullable().optional(),
    // License overrides (E2E-audit P0 fix): when present, the carried-over
    // BillingSubscription is re-priced with these instead of the old terms.
    licenseModel: z.enum(["FLAT_FEE", "PER_SEAT"]).optional(),
    licenseCycle: z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]).optional(),
    licenseFeePaise: z.coerce.number().int().positive().optional(),
    licenseRatePerSeatPaise: z.number().int().min(1).optional(),
  })
  .superRefine(validateContractLicenseInput);

type SupersedeBody = z.infer<typeof BodySchema>;

function resolveEffectiveWindow(
  old: { effectiveFrom: Date; effectiveTo: Date | null },
  body: SupersedeBody,
  now: Date,
): { effectiveFrom: Date; effectiveTo: Date | null } {
  // RENEWAL chains off the old term's end; AMENDMENT cuts over now.
  const renewalDefaultStart = old.effectiveTo ?? now;
  const defaultStart = body.reason === "RENEWAL" ? renewalDefaultStart : now;
  const effectiveFrom = body.effectiveFrom ?? defaultStart;

  // RENEWAL default = same duration as the old term; AMENDMENT keeps the
  // old end date (the term length isn't changing, only the terms).
  let defaultTo: Date | null = old.effectiveTo;
  if (body.reason === "RENEWAL") {
    defaultTo = old.effectiveTo
      ? new Date(
          effectiveFrom.getTime() +
            (old.effectiveTo.getTime() - old.effectiveFrom.getTime()),
        )
      : null;
  }
  const effectiveTo =
    body.effectiveTo !== undefined ? body.effectiveTo : defaultTo;

  if (
    effectiveTo !== null &&
    effectiveTo.getTime() <= effectiveFrom.getTime()
  ) {
    throw Object.assign(
      new Error("effectiveTo must be strictly after effectiveFrom"),
      { httpStatus: 400, code: "INVALID_EFFECTIVE_WINDOW" },
    );
  }

  return { effectiveFrom, effectiveTo };
}

function resolveNextSubscriptionModel(
  body: SupersedeBody,
  oldModel: "FLAT_FEE" | "PER_SEAT" | null | undefined,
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
  return oldModel ?? "FLAT_FEE";
}

function buildRepricedSubscriptionUpdateData(
  oldSubscription: {
    model: "FLAT_FEE" | "PER_SEAT" | null;
    cycle: "MONTHLY" | "QUARTERLY" | "ANNUAL";
    ratePerSeatPaise: number | bigint | null;
    flatFeePaise: number | bigint | null;
  },
  successorId: string,
  body: SupersedeBody,
  effectiveFrom: Date,
  effectiveTo: Date | null,
) {
  const subCycle = body.licenseCycle ?? oldSubscription.cycle;
  const subCycleEnd = nextPeriodEnd(effectiveFrom, subCycle);
  const nextModel = resolveNextSubscriptionModel(body, oldSubscription.model);
  const isPerSeat = nextModel === "PER_SEAT";

  let ratePerSeatPaise: number | null = null;
  if (isPerSeat) {
    if (body.licenseRatePerSeatPaise !== undefined) {
      ratePerSeatPaise = body.licenseRatePerSeatPaise;
    } else if (oldSubscription.ratePerSeatPaise !== null) {
      ratePerSeatPaise = Number(oldSubscription.ratePerSeatPaise);
    }
  }

  let flatFeePaise: number | null = null;
  if (!isPerSeat) {
    if (body.licenseFeePaise !== undefined) {
      flatFeePaise = body.licenseFeePaise;
    } else if (oldSubscription.flatFeePaise !== null) {
      flatFeePaise = Number(oldSubscription.flatFeePaise);
    }
  }

  return {
    contractId: successorId,
    model: nextModel,
    cycle: subCycle,
    ratePerSeatPaise,
    flatFeePaise,
    currentCycleStart: effectiveFrom,
    currentCycleEnd: subCycleEnd,
    nextInvoiceDate: subCycleEnd,
    startsAt: effectiveFrom,
    endsAt: effectiveTo ?? null,
    renewalReminderSentAt: null,
  };
}

export async function POST(
  req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; contractId: string }>;
  },
) {
  const { orgId, contractId } = await params;
  const access = await requireOrgAccess(orgId, {
    permission: "contracts.manage",
    canSponsor: true,
    requireActive: true,
  });
  if (access.error) return access.error;

  const raw = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid body", detail: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const body = parsed.data;

  try {
    let stagedBells: StagedTrigger[] = [];
    let stagedEmails: StagedEmail[] = [];
    const result = await prisma.$transaction(async (tx) => {
      stagedBells = [];
      stagedEmails = [];
      const old = await tx.contract.findFirst({
        where: { id: contractId, organizationId: orgId },
      });
      if (!old) {
        throw Object.assign(new Error("Contract not found"), {
          httpStatus: 404,
        });
      }
      if (old.status !== "ACTIVE") {
        throw Object.assign(
          new Error("Only an ACTIVE contract can be superseded"),
          { httpStatus: 409, code: "CONTRACT_NOT_ACTIVE" },
        );
      }
      if (old.supersededByContractId) {
        throw Object.assign(new Error("Contract already superseded"), {
          httpStatus: 409,
          code: "CONTRACT_ALREADY_SUPERSEDED",
        });
      }

      if (body.rateCardId !== undefined && body.rateCardId !== null) {
        const validCard = await tx.rateCard.findFirst({
          where: { id: body.rateCardId, ownerOrgId: orgId },
          select: { id: true },
        });
        if (!validCard) {
          throw Object.assign(
            new Error("RateCard does not belong to this organization"),
            { httpStatus: 400, code: "INVALID_RATE_CARD" },
          );
        }
      }

      const now = new Date();
      // Supersede signs the successor, so it needs the same live PO a signing does.
      if (access.org.requiresPO) {
        const livePo = old.purchaseOrderId
          ? await tx.purchaseOrder.count({
              where: {
                id: old.purchaseOrderId,
                organizationId: orgId,
                status: "ACTIVE",
                ...unexpiredPurchaseOrder(now),
              },
            })
          : 0;
        if (livePo === 0) {
          throw Object.assign(
            new Error(
              "This organisation needs an active purchase order on every signed contract. Attach an active purchase order and try again.",
            ),
            { httpStatus: 409, code: "PO_REQUIRED" },
          );
        }
      }

      const { effectiveFrom, effectiveTo } = resolveEffectiveWindow(
        old,
        body,
        now,
      );

      const hasLicenseOverride =
        body.licenseModel !== undefined ||
        body.licenseCycle !== undefined ||
        body.licenseFeePaise !== undefined ||
        body.licenseRatePerSeatPaise !== undefined;

      const oldSubscription = await tx.billingSubscription.findUnique({
        where: { contractId: old.id },
      });
      if (!oldSubscription && hasLicenseOverride) {
        throw Object.assign(
          new Error(
            "Cannot re-price license on a contract without an existing subscription",
          ),
          { httpStatus: 409, code: "NO_SUBSCRIPTION_TO_REPRICE" },
        );
      }

      // Insert successor as DRAFT first so `contract_one_active_per_billing_account_idx`
      // (`WHERE status = 'ACTIVE'`) is never violated while `old` is still ACTIVE.
      const draftSuccessor = await tx.contract.create({
        data: {
          organizationId: old.organizationId,
          billingAccountId: old.billingAccountId,
          purchaseOrderId: old.purchaseOrderId,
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

      // #1132 follow-up — claim the old contract via CAS BEFORE re-pointing
      // programs and before promoting the successor to ACTIVE.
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
        throw Object.assign(
          new Error("Contract already superseded by a concurrent request"),
          { httpStatus: 409, code: "CONTRACT_ALREADY_SUPERSEDED" },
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

      // E2E-audit P0 fix — LICENSE CONTINUITY. The BillingSubscription is
      // 1:1 with the contract (contractId @unique) AND with the billing
      // account, and supersession used to leave it stranded on the retired
      // term: the successor was unlicensed while the dead row kept its seat
      // count frozen (and, before the invoice-cron guard, kept billing).
      // Re-point the row onto the successor in the same tx — programs get
      // the same treatment — re-pricing from the override fields when given
      // and restarting the billing clock at the new effectiveFrom. No row is
      // deleted; the money trail on invoices stays untouched.
      if (oldSubscription) {
        await tx.billingSubscription.update({
          where: { id: oldSubscription.id },
          data: buildRepricedSubscriptionUpdateData(
            oldSubscription,
            successor.id,
            body,
            effectiveFrom,
            effectiveTo,
          ),
        });
      }

      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          actorMembershipId: access.member.id,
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

      const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}/billing`;
      const kind =
        body.reason === "RENEWAL" ? "CONTRACT_RENEWED" : "CONTRACT_ACTIVATED";
      const effectiveDateVal = successor.effectiveFrom ?? new Date();
      const operatorRows = tx.membership?.findMany
        ? await tx.membership.findMany({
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
            orgName: access.org.name,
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
          orgName: access.org.name,
          effectiveDate: effectiveDateVal,
          dashboardUrl,
        })) ?? [];

      return successor;
    });

    try {
      await flushNotificationsAfter(
        {
          bells: stagedBells,
          emails:
            stagedEmails.length > 0
              ? [
                  {
                    rows: stagedEmails,
                    emailType: ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
                    budgetMs: EMAIL_BUDGET_MS.REQUEST,
                  },
                ]
              : [],
        },
        "org.contract.superseded",
      );
    } catch (notifyErr) {
      console.error("[org.contract.superseded] notify failed:", notifyErr);
    }

    if (
      body.reason === "AMENDMENT" &&
      typeof prisma.organization?.findUnique === "function"
    ) {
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

    return NextResponse.json(
      { contract: result, supersededContractId: contractId },
      { status: 201 },
    );
  } catch (err) {
    if (err instanceof Error && "httpStatus" in err) {
      const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
      const code = "code" in err ? err.code : undefined;
      return NextResponse.json(
        { error: err.message, ...(code ? { code } : {}) },
        { status },
      );
    }
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    throw err;
  }
}
