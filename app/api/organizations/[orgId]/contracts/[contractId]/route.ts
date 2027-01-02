/**
 * GET    /api/organizations/[orgId]/contracts/[contractId]
 * PATCH  /api/organizations/[orgId]/contracts/[contractId]
 * DELETE /api/organizations/[orgId]/contracts/[contractId]
 *
 * Contracts form the root of the Program/Invoice hierarchy, so the
 * DELETE path is narrow: only DRAFT contracts (no programs, no
 * invoices) can be hard-deleted. Active contracts must be TERMINATED
 * via PATCH — the audit trail would otherwise lose continuity.
 */

import * as Sentry from "@sentry/nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import prisma, { type Tx } from "@/lib/prisma";
import {
  withSettlementCurrency,
  withAmountCurrency,
} from "@/lib/payments/settlement-currency";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { visibleInvoiceWhere } from "@/lib/enterprise/invoice-visibility";
import { readCreditedSettlements } from "@/lib/payments/billing/invoice-balance";
import { transitionContract } from "@/lib/enterprise/transitions";
import { getContractLockState } from "@/lib/enterprise/config-lock";
import { licenceSetByUs } from "@/lib/enterprise/licence-period";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { closeContractSeats } from "@/lib/api/organizations/seat-count";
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
import { getAppUrl } from "@/lib/url";
import { CONTRACT_STATUS_LABEL } from "@/lib/labels/org-labels";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  licenceUsedUntil,
  quoteUsedLicence,
  reportHeldLicenceInvoice,
  settleUsedLicence,
  type SettledLicence,
} from "@/lib/payments/billing/used-licence";
import { LicenceBillPaiseSchema } from "@/schemas/contracts";

// Term fields that lock once the contract leaves DRAFT or starts billing
// (#777 §B). `autoRenew` is a safe forward-looking toggle — editable always.
const TERM_FIELDS = [
  "effectiveFrom",
  "effectiveTo",
  "paymentTermsDays",
  "terms",
] as const;

const CONTRACT_INVOICES_SHOWN = 20;

/** Places still running or to come on the contract's programs: they block ending it. */
const countLivePlaces = (
  db: Pick<Tx, "programAssignment">,
  contractId: string,
  now: Date,
) =>
  db.programAssignment.count({
    where: {
      program: { contractId },
      status: { in: ["ACTIVE", "PAUSED"] },
      periodEnd: { gte: now },
    },
  });

/** Invoices billed under it and still owed: they block ending it too. */
const countUnpaidInvoices = (
  db: Pick<Tx, "organizationInvoice">,
  contractId: string,
) =>
  db.organizationInvoice.count({
    where: { contractId, status: { in: ["ISSUED", "OVERDUE"] } },
  });

const ContractStatusSchema = z.enum([
  "DRAFT",
  "ACTIVE",
  "EXPIRED",
  "TERMINATED",
]);

const PatchBodySchema = z
  .object({
    status: ContractStatusSchema.optional(),
    signedAt: z.coerce.date().nullable().optional(),
    effectiveFrom: z.coerce.date().optional(),
    effectiveTo: z.coerce.date().nullable().optional(),
    paymentTermsDays: z.coerce.number().int().min(1).max(120).optional(),
    autoRenew: z.coerce.boolean().optional(),
    terms: z.unknown().optional(),
    purchaseOrderId: z.string().min(1).nullable().optional(),
    licenceBillPaise: LicenceBillPaiseSchema,
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "PATCH body must contain at least one field",
  });

export async function GET(
  _req: NextRequest,
  {
    params,
  }: {
    params: Promise<{ orgId: string; contractId: string }>;
  },
) {
  const { orgId, contractId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "contracts.read",
    canSponsor: true,
  });
  if (access.error) return access.error;

  const contract = await prisma.contract.findFirst({
    relationLoadStrategy: "join",
    where: { id: contractId, organizationId: orgId },
    include: {
      billingAccount: true,
      purchaseOrder: true,
      programs: {
        include: {
          licensedSeatConfig: true,
          creditPoolConfig: true,
          _count: { select: { assignments: true } },
        },
      },
      subscription: true,
    },
  });
  if (!contract) {
    return NextResponse.json({ error: "Contract not found" }, { status: 404 });
  }
  // Surface the in-use lock so the detail/edit drawer can disable term
  // fields (effective dates, payment terms) without a second round-trip
  // (#777 §B). autoRenew stays editable regardless.
  const { locked } = await getContractLockState(contractId, contract.status);
  // Money rows only for a role that reads billing; the same draft rule as the register.
  const invoiceWhere = {
    organizationId: orgId,
    contractId,
    ...visibleInvoiceWhere(access.member.role),
  };
  const billing = hasOrgPermission(access.member, "billing.read")
    ? await Promise.all([
        prisma.organizationInvoice.findMany({
          where: invoiceWhere,
          orderBy: { createdAt: "desc" },
          take: CONTRACT_INVOICES_SHOWN,
          select: {
            id: true,
            invoiceNumber: true,
            totalPaise: true,
            status: true,
            dueDate: true,
            issuedAt: true,
          },
        }),
        prisma.organizationInvoice.count({ where: invoiceWhere }),
      ])
    : null;
  const credited = await readCreditedSettlements(
    prisma,
    billing?.[0].map((invoice) => invoice.id) ?? [],
  );
  // Only for whoever can replace or end it: what doing so today would invoice.
  const licenceBill =
    contract.status === "ACTIVE" &&
    contract.subscription &&
    hasOrgPermission(access.member, "contracts.manage")
      ? await quoteUsedLicence(prisma, {
          organizationId: orgId,
          sub: contract.subscription,
          until: licenceUsedUntil(new Date(), contract.effectiveTo),
        })
      : null;
  return NextResponse.json(
    withAmountCurrency({
      licenceBill,
      ...(billing && {
        invoices: billing[0].map((invoice) => ({
          ...invoice,
          settledByCreditNote: credited.get(invoice.id)?.byCreditNote ?? false,
        })),
        invoiceCount: billing[1],
      }),
      blockers: {
        livePlaces: await countLivePlaces(prisma, contractId, new Date()),
        unpaidInvoices: await countUnpaidInvoices(prisma, contractId),
      },
      contract: {
        ...contract,
        billingAccount: withSettlementCurrency(contract.billingAccount),
        purchaseOrder:
          contract.purchaseOrder &&
          withSettlementCurrency(contract.purchaseOrder),
        locked,
      },
    }),
  );
}

// TODO(#1332 server-actions): kept as a Route Handler + useMutation to match the
// rest of the dashboard. New first-party form mutations should prefer a Server
// Action (co-located write + revalidate, progressive enhancement) per the
// agreed direction — migrate this when the dashboard converges on that pattern.
export async function PATCH(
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
  const parsed = PatchBodySchema.safeParse(raw);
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
    const apply = async (tx: Tx) => {
      stagedBells = [];
      stagedEmails = [];
      let settled: SettledLicence | null = null;
      const current = await tx.contract.findFirst({
        where: { id: contractId, organizationId: orgId },
      });
      if (!current) {
        throw Object.assign(new Error("Contract not found"), {
          httpStatus: 404,
        });
      }

      // contract_effective_order holds on the stored dates merged with this edit.
      const effectiveFrom = body.effectiveFrom ?? current.effectiveFrom;
      const effectiveTo =
        body.effectiveTo !== undefined ? body.effectiveTo : current.effectiveTo;
      if (effectiveTo && effectiveTo.getTime() <= effectiveFrom.getTime()) {
        throw Object.assign(
          new Error("effectiveTo must be after effectiveFrom"),
          { httpStatus: 400 },
        );
      }

      // Reject term edits (effective dates, payment terms) once the
      // contract is in use — those terms are committed the moment it's
      // signed or starts billing (#777 §B). autoRenew/status stay open.
      const touchesTerms = TERM_FIELDS.some((f) => body[f] !== undefined);
      if (touchesTerms) {
        const { locked } = await getContractLockState(
          contractId,
          current.status,
          tx,
        );
        if (locked) {
          throw Object.assign(
            new Error(
              "Contract terms are locked once it's signed or billing has started. Only auto-renew can be changed.",
            ),
            { httpStatus: 409, code: "CONTRACT_TERMS_LOCKED" },
          );
        }
      }

      // Starting a licence draft would put a fee in force that the platform
      // never set.
      if (body.status === "ACTIVE" && current.status === "DRAFT") {
        const account = await tx.billingAccount.findUnique({
          where: { id: current.billingAccountId },
          select: { fundingSource: true },
        });
        const subscription = await tx.billingSubscription.findUnique({
          where: { contractId },
          select: { id: true },
        });
        if (account?.fundingSource === "LICENSE" || subscription) {
          throw licenceSetByUs();
        }
      }

      const signs =
        (body.status === "ACTIVE" && current.status !== "ACTIVE") ||
        (body.signedAt !== undefined &&
          body.signedAt !== null &&
          current.signedAt === null);
      const purchaseOrderId =
        body.purchaseOrderId !== undefined
          ? body.purchaseOrderId
          : current.purchaseOrderId;
      if (access.org.requiresPO && signs && !purchaseOrderId) {
        throw Object.assign(
          new Error(
            "This organisation needs a purchase order on every signed contract. Attach an active purchase order and try again.",
          ),
          { httpStatus: 409, code: "PO_REQUIRED" },
        );
      }

      if (body.purchaseOrderId) {
        const po = await tx.purchaseOrder.findUnique({
          where: { id: body.purchaseOrderId },
          select: { organizationId: true },
        });
        if (!po || po.organizationId !== orgId) {
          throw Object.assign(
            new Error("PurchaseOrder does not belong to this organization"),
            { httpStatus: 400 },
          );
        }
      }

      // Anti-orphan guard: terminating an ACTIVE contract that still has
      // ProgramAssignments inside their current cycle would leave those
      // members entitled to a benefit with no parent contract — checkout
      // would then 500 on the assignment lookup. Force the operator to
      // cancel the assignments (or wait for the cycle to roll) before
      // they can terminate. EXPIRED is fine: the cycle naturally ended.
      if (body.status === "TERMINATED" && current.status === "ACTIVE") {
        const liveAssignmentCount = await countLivePlaces(
          tx,
          contractId,
          new Date(),
        );
        if (liveAssignmentCount > 0) {
          throw Object.assign(
            new Error(
              `Cannot terminate a contract with ${liveAssignmentCount} active assignment(s) in the current cycle. Cancel the assignments first or wait for the cycle to expire.`,
            ),
            { httpStatus: 409 },
          );
        }

        // Ending a contract with invoices still owed would sever the money
        // trail. A draft invoice has not billed yet, so it does not block.
        const outstandingInvoices = await countUnpaidInvoices(tx, contractId);
        if (outstandingInvoices > 0) {
          throw Object.assign(new Error("CONTRACT_HAS_OUTSTANDING_INVOICES"), {
            httpStatus: 409,
            code: "CONTRACT_HAS_OUTSTANDING_INVOICES",
            counts: { outstandingInvoices },
          });
        }
      }

      const defaultSignedAt =
        body.status === "ACTIVE" &&
        current.status !== "ACTIVE" &&
        body.signedAt === undefined
          ? (current.signedAt ?? new Date())
          : undefined;

      const scalarData = {
        ...(body.signedAt !== undefined
          ? { signedAt: body.signedAt }
          : defaultSignedAt !== undefined
            ? { signedAt: defaultSignedAt }
            : {}),
        ...(body.effectiveFrom !== undefined && {
          effectiveFrom: body.effectiveFrom,
        }),
        ...(body.effectiveTo !== undefined && {
          effectiveTo: body.effectiveTo,
        }),
        ...(body.paymentTermsDays !== undefined && {
          paymentTermsDays: body.paymentTermsDays,
        }),
        ...(body.autoRenew !== undefined && { autoRenew: body.autoRenew }),
        ...(body.terms !== undefined && {
          terms: JSON.parse(JSON.stringify(body.terms)),
        }),
        ...(body.purchaseOrderId !== undefined && {
          purchaseOrderId: body.purchaseOrderId,
        }),
      };

      if (body.status !== undefined && body.status !== current.status) {
        // CAS — the allowed-from guard rides the WHERE, so a concurrent
        // transition (or a stale tab re-activating a TERMINATED contract)
        // matches zero rows and 409s. Status transitions get dedicated audit
        // actions so the timeline reads cleanly.
        const action =
          body.status === "ACTIVE"
            ? AUDIT_ACTIONS.CONTRACT.CONTRACT_SIGNED
            : body.status === "TERMINATED"
              ? AUDIT_ACTIONS.CONTRACT.CONTRACT_TERMINATED
              : body.status === "EXPIRED"
                ? AUDIT_ACTIONS.CONTRACT.CONTRACT_EXPIRED
                : AUDIT_ACTIONS.CONTRACT.CONTRACT_CREATED;
        const closedAt = new Date();
        const subscription =
          current.status === "ACTIVE" && body.status !== "ACTIVE"
            ? await tx.billingSubscription.findUnique({
                where: { contractId },
              })
            : null;
        if (subscription) {
          settled = await settleUsedLicence(tx, {
            organizationId: orgId,
            actorOrgMembershipId: access.member.id,
            sub: subscription,
            paymentTermsDays: current.paymentTermsDays,
            until: licenceUsedUntil(closedAt, current.effectiveTo),
            nextStart: closedAt,
            ends: true,
            expectedTotalPaise: body.licenceBillPaise,
          });
        }
        await transitionContract(tx, {
          where: { id: contractId, organizationId: orgId },
          to: body.status,
          data: scalarData,
          audit: {
            organizationId: orgId,
            actorOrgMembershipId: access.member.id,
            category: "CONTRACT",
            action,
            description: `Contract status: ${CONTRACT_STATUS_LABEL[current.status]} → ${CONTRACT_STATUS_LABEL[body.status]}`,
            details: {
              contractId,
              from: current.status,
              to: body.status,
            },
          },
        });

        const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}/contracts/${contractId}`;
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
        const operatorUserIds = operatorRows.map((r) => r.userId);

        if (body.status === "ACTIVE" && current.status !== "ACTIVE") {
          const effectiveFromVal =
            body.effectiveFrom ?? current.effectiveFrom ?? new Date();
          const effectiveToVal =
            body.effectiveTo !== undefined
              ? body.effectiveTo
              : current.effectiveTo;
          await dispatchWebhookEvent({
            prisma: tx,
            organizationId: orgId,
            eventType: "contract.signed",
            payload: {
              contractId,
              billingAccountId: current.billingAccountId,
              status: "ACTIVE",
              signedAt: (
                body.signedAt ??
                defaultSignedAt ??
                current.signedAt ??
                new Date()
              ).toISOString(),
              effectiveFrom: effectiveFromVal.toISOString(),
              effectiveTo: effectiveToVal?.toISOString() ?? null,
              supersededContractId: null,
              reason: null,
            },
          });

          stagedBells =
            (await notifyOrgContractStatusChanged(
              orgId,
              {
                orgName: access.org.name,
                status: "ACTIVE",
                effectiveDate: effectiveFromVal.toISOString(),
                dashboardUrl,
              },
              { tx },
            )) ?? [];
          stagedEmails = await stageOrgContractAndSeatEmail(tx, {
            recipientUserIds: operatorUserIds,
            entityId: contractId,
            kind: "CONTRACT_ACTIVATED",
            orgName: access.org.name,
            effectiveDate: effectiveFromVal,
            dashboardUrl,
          });
        }

        // #779 §A / #1846 SM-C14 — a dead contract takes its programs and
        // their live seats down with it in this same tx, through the same
        // helper the nightly expiry job uses: ACTIVE and PAUSED seats close,
        // an in-period seat ends now, the billed seat count is released, and
        // each seat gets its own audit row. TERMINATED is pre-guarded above
        // against in-period seats, so for it this only tidies seats whose
        // period already ended.
        if (body.status === "TERMINATED" || body.status === "EXPIRED") {
          await closeContractSeats(tx, {
            contractId,
            organizationId: orgId,
            actorOrgMembershipId: access.member.id,
            contractStatus: body.status,
            now: closedAt,
          });
          if (typeof tx.billingSubscription?.updateMany === "function") {
            await tx.billingSubscription.updateMany({
              where: { contractId },
              data: { endsAt: closedAt, activeSeatCount: 0 },
            });
          }
          stagedBells =
            (await notifyOrgContractStatusChanged(
              orgId,
              {
                orgName: access.org.name,
                status: body.status,
                effectiveDate: closedAt.toISOString(),
                dashboardUrl,
              },
              { tx },
            )) ?? [];
          stagedEmails = await stageOrgContractAndSeatEmail(tx, {
            recipientUserIds: operatorUserIds,
            entityId: contractId,
            kind: "CONTRACT_ENDED",
            orgName: access.org.name,
            effectiveDate: closedAt,
            dashboardUrl,
          });
        }
      } else if (Object.keys(scalarData).length > 0) {
        await tx.contract.update({
          where: { id: contractId },
          data: scalarData,
        });
      }

      // updateMany returns no row — re-read in-tx for the response body.
      const updated = await tx.contract.findUniqueOrThrow({
        where: { id: contractId },
      });
      return { updated, settled };
    };
    // Retried on a deadlock with a job that locks the contract before its licence.
    const { updated, settled } = await withSerializableRetry(() =>
      prisma.$transaction(apply, { maxWait: 10_000, timeout: 15_000 }),
    );

    await flushNotificationsAfter(
      {
        bells: [...stagedBells, ...(settled?.bells ?? [])],
        emails: [
          {
            rows: stagedEmails,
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
      "org.contract.status-changed",
    );
    await reportHeldLicenceInvoice(orgId, settled?.invoice ?? null);

    return NextResponse.json({ contract: updated });
  } catch (err) {
    if (err instanceof Error && "httpStatus" in err) {
      const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
      const code =
        "code" in err && typeof err.code === "string" ? err.code : undefined;
      // #779 §A — forward counts so the UI can render the outstanding-invoice
      // wind-down message alongside the existing terms-lock code.
      const counts =
        "counts" in err && err.counts && typeof err.counts === "object"
          ? err.counts
          : undefined;
      return NextResponse.json(
        {
          error: err.message,
          ...(code && { code }),
          ...(counts && { counts }),
          ...(err instanceof OpsRefusal && err.detail),
        },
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

export async function DELETE(
  _req: NextRequest,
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

  try {
    await prisma.$transaction(async (tx) => {
      const current = await tx.contract.findFirst({
        where: { id: contractId, organizationId: orgId },
        include: { _count: { select: { programs: true } } },
      });
      if (!current) {
        throw Object.assign(new Error("Contract not found"), {
          httpStatus: 404,
        });
      }
      if (current.status !== "DRAFT") {
        throw Object.assign(
          new Error(
            "Only DRAFT contracts can be deleted. Use PATCH status=TERMINATED for active contracts.",
          ),
          { httpStatus: 409 },
        );
      }
      if (current._count.programs > 0) {
        throw Object.assign(
          new Error("Cannot delete a contract that has programs attached."),
          { httpStatus: 409 },
        );
      }
      if (typeof tx.rateCard?.deleteMany === "function") {
        await tx.rateCard.deleteMany({
          where: { ownerContractId: contractId },
        });
      }
      await tx.contract.delete({ where: { id: contractId } });
      await tx.orgAuditLog.create({
        data: {
          organizationId: orgId,
          actorOrgMembershipId: access.member.id,
          category: "CONTRACT",
          action: AUDIT_ACTIONS.CONTRACT.CONTRACT_TERMINATED,
          description: "Draft contract deleted",
          details: { contractId },
        },
      });
    });
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    if (err instanceof Error && "httpStatus" in err) {
      const status = typeof err.httpStatus === "number" ? err.httpStatus : 500;
      return NextResponse.json({ error: err.message }, { status });
    }
    Sentry.captureException(
      err instanceof Error ? err : new Error(String(err)),
      { tags: { subsystem: "enterprise" } },
    );
    throw err;
  }
}
