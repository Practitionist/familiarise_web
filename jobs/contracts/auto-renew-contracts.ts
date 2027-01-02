/**
 * #779 §A — Cron: auto-renew expiring contracts.
 *
 * Schedule: the ticker's daily window from 03:00 UTC, on a slot BEFORE
 * advance-program-cycles and expire-contracts, which select by the same window
 * start. Renewal must win the race with expiry: expire-contracts leaves an un-renewed
 * autoRenew contract alone for one day after it ends (`expiryCohortWhere`), and
 * this job flips a renewed contract to EXPIRED itself.
 *
 * Per contract due for renewal (status ACTIVE, autoRenew, effectiveTo<=now,
 * autoRenewedAt null):
 *   1. Claim by stamping autoRenewedAt (gate doubles as the distributed lock).
 *   2. Mint the RENEWAL successor as DRAFT (same org/billingAccount/terms;
 *      effectiveFrom = old effectiveTo; effectiveTo = one term later).
 *   3. Flip old → EXPIRED with the supersession link, then the successor →
 *      ACTIVE: a billing account holds one ACTIVE contract at a time.
 *
 * Concurrency: candidates findMany (bounded) → per-row Serializable
 * $transaction → conditional updateMany claim (count===0 ⇒ skip) → side effects
 * in same tx → OrgAuditLog row. Mirrors jobs/contracts/expire-contracts.ts.
 */

import prisma from "@/lib/prisma";
import type { PrismaLike } from "@/lib/prisma";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { formatAuditDate } from "@/lib/labels/org-labels";
import { Prisma } from "@prisma/client";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { createRunReport } from "@/lib/email/send-report";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { transitionContract } from "@/lib/enterprise/transitions";
import { renewedEnd, renewedStart } from "@/lib/enterprise/contract-term";
import {
  announceSettledLicence,
  settleEndedTerm,
  type SettledLicence,
} from "@/lib/payments/billing/used-licence";
import { dispatchWebhookEvent } from "@/lib/enterprise/outbound-webhooks/dispatch";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import {
  attemptStaged,
  type StagedRecipientEmail as StagedEmail,
} from "@/lib/email/send-to-recipients";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgContractAndSeatEmail,
} from "@/lib/email/senders/onboarding";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { notifyOrgContractStatusChanged } from "@/lib/novu/org-workflows";
import { getAppUrl } from "@/lib/url";

const BATCH_SIZE = 500;

interface RenewStats {
  scanned: number;
  renewed: number;
  skipped: number;
  failed: number;
}

type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function stageAutoRenewedNotifications(
  tx: TxClient,
  args: {
    organizationId: string;
    orgName: string;
    successorId: string;
    oldTo: Date;
  },
): Promise<{
  stagedBells: StagedTrigger[];
  stagedEmails: StagedEmail[];
}> {
  const { organizationId, orgName, successorId, oldTo } = args;
  const dashboardUrl = `${getAppUrl()}/dashboard/organization/${organizationId}/contracts/${successorId}`;
  const operatorRows = tx.orgMembership?.findMany
    ? await tx.orgMembership.findMany({
        where: {
          organizationId,
          status: "ACTIVE",
          role: { in: ["OWNER", "MAINTAINER"] },
        },
        select: { userId: true },
      })
    : [];
  const stagedBells =
    (await notifyOrgContractStatusChanged(
      organizationId,
      {
        orgName,
        status: "RENEWED",
        effectiveDate: oldTo.toISOString(),
        dashboardUrl,
      },
      { tx },
    )) ?? [];
  const stagedEmails = await stageOrgContractAndSeatEmail(tx, {
    recipientUserIds: operatorRows.map((r) => r.userId),
    entityId: successorId,
    kind: "CONTRACT_RENEWED",
    orgName,
    effectiveDate: oldTo,
    dashboardUrl,
  });
  return { stagedBells, stagedEmails };
}

async function notifyAutoRenewedContract(
  contractId: string,
  stagedBells: StagedTrigger[],
  stagedEmails: StagedEmail[],
): Promise<void> {
  try {
    for (const bell of stagedBells) await attemptTrigger(bell);
    if (stagedEmails.length > 0) {
      await attemptStaged(
        stagedEmails,
        ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
        EMAIL_BUDGET_MS.JOB,
      );
    }
  } catch (notifyErr) {
    console.error(
      `[auto-renew-contracts] notify failed for contract ${contractId}:`,
      notifyErr,
    );
  }
}

/** Contracts due for renewal by `asOf`; shared by the run and the ticker's idle probe. */
function renewalDueWhere(asOf: Date): Prisma.ContractWhereInput {
  return {
    status: "ACTIVE",
    autoRenew: true,
    autoRenewedAt: null,
    effectiveTo: { lte: asOf, not: null },
  };
}

/** Ticker idle probe: the cohort at `now` covers any window start at or before it. */
export async function hasAutoRenewContractsWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.contract.findFirst({
    where: renewalDueWhere(now),
    select: { id: true },
  });
  return row !== null;
}

// fail-closed: renewal mints the next contract period the checkout sponsorship resolver reads.
export async function runAutoRenewContracts(opts: {
  limit?: number;
  windowStart?: Date;
}): Promise<RenewStats> {
  return withCronLock(
    "auto-renew-contracts",
    { failMode: "closed" },
    ({ signal }) => autoRenewContracts({ ...opts, signal }),
  );
}

/** Every candidate leaves the cohort on claim, so `limit` is a plain oldest-first bite. */
async function autoRenewContracts(opts: {
  limit?: number;
  windowStart?: Date;
  signal: AbortSignal;
}): Promise<RenewStats> {
  const failures = createRunFailureReporter("jobs");
  const notices = createRunReport();
  const stats: RenewStats = { scanned: 0, renewed: 0, skipped: 0, failed: 0 };
  const now = new Date();
  const asOf = opts.windowStart ?? now;

  const due = await prisma.contract.findMany({
    where: renewalDueWhere(asOf),
    orderBy: { effectiveTo: "asc" },
    take: opts.limit ?? BATCH_SIZE,
    select: {
      id: true,
      organizationId: true,
      billingAccountId: true,
      purchaseOrderId: true,
      effectiveFrom: true,
      effectiveTo: true,
      paymentTermsDays: true,
      autoRenew: true,
      rateCardId: true,
      organization: { select: { name: true } },
    },
  });
  stats.scanned = due.length;

  for (const c of due) {
    if (opts.signal.aborted) break;
    // effectiveTo is guaranteed non-null by the query filter.
    const oldFrom = c.effectiveFrom;
    const oldTo = c.effectiveTo as Date;
    try {
      // #1132 follow-up — transient P2034 aborts now retry; persistent ones
      // keep the outer catch's skip semantics (next-day recovery).
      const result = await withSerializableRetry(() =>
        prisma.$transaction(
          async (tx) => {
            // Claim: stamp autoRenewedAt only while still ACTIVE + unstamped.
            const claim = await tx.contract.updateMany({
              where: { id: c.id, status: "ACTIVE", autoRenewedAt: null },
              data: { autoRenewedAt: now },
            });
            if (claim.count === 0) return { renewed: false as const };

            // Same term again: successor runs [oldTo, oldTo + one term].
            const replaced = await tx.contract.findUnique({
              where: { supersededByContractId: c.id },
              select: {
                effectiveFrom: true,
                effectiveTo: true,
                supersessionReason: true,
              },
            });
            const oldSubscription = await tx.billingSubscription.findUnique({
              where: { contractId: c.id },
            });
            const newTo = renewedEnd(
              { effectiveFrom: oldFrom, effectiveTo: oldTo },
              replaced?.supersessionReason === "RENEWAL" ? replaced : null,
              oldSubscription?.startsAt,
            );

            const successor = await tx.contract.create({
              data: {
                organizationId: c.organizationId,
                billingAccountId: c.billingAccountId,
                purchaseOrderId: c.purchaseOrderId,
                status: "DRAFT",
                signedAt: now,
                effectiveFrom: oldTo,
                effectiveTo: newTo,
                paymentTermsDays: c.paymentTermsDays,
                autoRenew: c.autoRenew,
                rateCardId: c.rateCardId,
              },
            });

            await transitionContract(tx, {
              where: { id: c.id, supersededByContractId: null },
              to: "EXPIRED",
              data: {
                supersededByContractId: successor.id,
                supersededAt: now,
                supersessionReason: "RENEWAL",
              },
            });
            await transitionContract(tx, {
              where: { id: successor.id },
              to: "ACTIVE",
            });

            // The licence moves to the successor. The old term's days are
            // invoiced first, on the old contract and before its places move;
            // while they can't be, the clock carries on and they are billed later.
            let licence: SettledLicence | null = null;
            if (oldSubscription) {
              licence = await settleEndedTerm(tx, {
                organizationId: c.organizationId,
                sub: oldSubscription,
                paymentTermsDays: c.paymentTermsDays,
                end: oldTo,
                ends: false,
              });
              await tx.billingSubscription.update({
                where: { id: oldSubscription.id },
                data: {
                  contractId: successor.id,
                  ...(licence?.moved && {
                    startsAt: renewedStart(oldSubscription.startsAt, oldTo),
                  }),
                  endsAt: newTo,
                  renewalReminderSentAt: null,
                },
              });
            }

            // Re-point the old contract's programs to the successor — without
            // this, the cycle engine sees their contract as non-ACTIVE at the
            // next periodEnd and CLOSEs every assignment instead of rolling,
            // which would defeat the renewal. Invoices keep their old
            // contractId (the money trail stays on the term that billed them).
            await tx.program.updateMany({
              where: { contractId: c.id },
              data: { contractId: successor.id },
            });

            await tx.orgAuditLog.create({
              data: {
                organizationId: c.organizationId,
                actorOrgMembershipId: null,
                targetOrgMembershipId: null,
                category: "CONTRACT",
                action: AUDIT_ACTIONS.CONTRACT.CONTRACT_AUTO_RENEWED,
                description: `Contract auto-renewed (${formatAuditDate(oldTo)} → ${formatAuditDate(newTo)})`,
                details: {
                  contractId: c.id,
                  successorContractId: successor.id,
                  effectiveFrom: oldTo.toISOString(),
                  effectiveTo: newTo.toISOString(),
                },
              },
            });

            await dispatchWebhookEvent({
              prisma: tx,
              organizationId: c.organizationId,
              eventType: "contract.signed",
              payload: {
                contractId: successor.id,
                billingAccountId: c.billingAccountId,
                status: "ACTIVE",
                signedAt: now.toISOString(),
                effectiveFrom: oldTo.toISOString(),
                effectiveTo: newTo.toISOString(),
                supersededContractId: c.id,
                reason: "RENEWAL",
              },
            });

            const { stagedBells, stagedEmails } =
              await stageAutoRenewedNotifications(tx, {
                organizationId: c.organizationId,
                orgName: c.organization.name,
                successorId: successor.id,
                oldTo,
              });

            return {
              renewed: true as const,
              successorId: successor.id,
              licence,
              stagedBells,
              stagedEmails,
            };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );

      if (result.renewed) {
        stats.renewed += 1;
        await notifyAutoRenewedContract(
          c.id,
          result.stagedBells,
          result.stagedEmails,
        );
        await announceSettledLicence(c.organizationId, result.licence, notices);
      } else {
        stats.skipped += 1;
      }
    } catch (err) {
      // supersededByContractId @unique tripped — another replica already
      // renewed this contract. Idempotent; skip cleanly.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        stats.skipped += 1;
        continue;
      }
      failures.add("auto-renew-contracts", err, { contractId: c.id });
      console.error(`[auto-renew-contracts] Failed for contract ${c.id}:`, err);
      stats.failed += 1;
    }
  }

  failures.flush();
  notices.flush();
  return stats;
}
