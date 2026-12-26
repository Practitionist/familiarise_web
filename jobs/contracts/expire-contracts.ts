/**
 * Cron: transition `Contract.status` from `ACTIVE` to `EXPIRED` for any
 * contract whose `effectiveTo` has passed.
 *
 * Schedule: the ticker's daily window from 03:00 UTC, on a slot after
 * auto-renew-contracts; both select contracts ended by the window start, and
 * an un-renewed autoRenew contract is left to auto-renew for one day.
 *
 * Soft enforcement: contract expiry does NOT take the org offline. The
 * `requireOrgAccess` helper continues to honour the org regardless of
 * contract status — the only effect is:
 *   1. New `OrganizationInvoice` rolls only generate while the contract
 *      is `ACTIVE` (per `jobs/billing/generate-subscription-invoices.ts`).
 *   2. Live `ProgramAssignment` rows (ACTIVE or PAUSED) are closed, an
 *      in-period one ending now, and their billed seats are released, so
 *      members stop drawing from program caps; in-flight bookings
 *      complete normally.
 *   3. The org dashboard renders an "Expired" banner so operators
 *      renew the contract.
 *
 * The licence days not yet invoiced are invoiced in the same transaction, while
 * the people on the licence are still counted.
 *
 * Idempotent: only flips rows still in `ACTIVE`. Re-running on the same
 * day is a no-op.
 */

import prisma from "@/lib/prisma";
import type { PrismaLike } from "@/lib/prisma";
import { Prisma, type OrgStatus } from "@prisma/client";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { BILLABLE_ORG_STATUSES } from "@/lib/enterprise/org-status";
import {
  announceSettledLicence,
  settleEndedTerm,
  type SettledLicence,
} from "@/lib/payments/billing/used-licence";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import { formatAuditDate } from "@/lib/labels/org-labels";
import { closeContractSeats } from "@/lib/api/organizations/seat-count";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import type { StagedRecipientEmail as StagedEmail } from "@/lib/email/send-to-recipients";
import { attemptStaged } from "@/lib/email/send-to-recipients";
import {
  ONBOARDING_EMAIL_TYPES,
  stageOrgContractAndSeatEmail,
} from "@/lib/email/senders/onboarding";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { notifyOrgContractStatusChanged } from "@/lib/novu/org-workflows";
import { getAppUrl } from "@/lib/url";

interface ExpireStats {
  scanned: number;
  expired: number;
  assignmentsClosed: number;
}

type TxClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function stageExpiredContractNotifications(
  tx: TxClient,
  contract: {
    id: string;
    organizationId: string;
    effectiveTo: Date | null;
    organization: { name: string } | null;
  },
): Promise<{
  stagedBells: StagedTrigger[];
  stagedEmails: StagedEmail[];
}> {
  const orgName = contract.organization?.name ?? "Organization";
  const dashboardUrl = `${getAppUrl()}/dashboard/organization/${contract.organizationId}/contracts/${contract.id}`;
  const operatorRows = tx.orgMembership?.findMany
    ? await tx.orgMembership.findMany({
        where: {
          organizationId: contract.organizationId,
          status: "ACTIVE",
          role: { in: ["OWNER", "MAINTAINER"] },
        },
        select: { userId: true },
      })
    : [];
  const stagedBells =
    (await notifyOrgContractStatusChanged(
      contract.organizationId,
      {
        orgName,
        status: "EXPIRED",
        effectiveDate: contract.effectiveTo?.toISOString(),
        dashboardUrl,
      },
      { tx },
    )) ?? [];
  const stagedEmails = await stageOrgContractAndSeatEmail(tx, {
    recipientUserIds: operatorRows.map((r) => r.userId),
    entityId: contract.id,
    kind: "CONTRACT_ENDED",
    orgName,
    effectiveDate: contract.effectiveTo ?? undefined,
    dashboardUrl,
  });
  return { stagedBells, stagedEmails };
}

/** Invoices the last days of the expiring contract's licence, if any are open. */
async function settleExpiredLicence(
  tx: TxClient,
  contract: {
    id: string;
    organizationId: string;
    effectiveTo: Date | null;
    paymentTermsDays: number;
    organization: { status: OrgStatus } | null;
  },
): Promise<SettledLicence | null> {
  const { effectiveTo, organization } = contract;
  if (!effectiveTo || !organization) return null;
  if (!BILLABLE_ORG_STATUSES.includes(organization.status)) return null;
  const sub = await tx.billingSubscription.findUnique({
    where: { contractId: contract.id },
  });
  if (!sub || sub.currentCycleStart >= effectiveTo) return null;
  return settleEndedTerm(tx, {
    organizationId: contract.organizationId,
    sub,
    paymentTermsDays: contract.paymentTermsDays,
    end: effectiveTo,
    ends: true,
  });
}

async function notifyExpiredContract(
  contractId: string,
  stagedBells: StagedTrigger[],
  stagedEmails: StagedEmail[],
): Promise<void> {
  for (const bell of stagedBells) {
    try {
      await attemptTrigger(bell);
    } catch (err) {
      console.error(
        `[expire-contracts] Bell dispatch failed for contract ${contractId}:`,
        err,
      );
    }
  }
  if (stagedEmails.length > 0) {
    try {
      await attemptStaged(
        stagedEmails,
        ONBOARDING_EMAIL_TYPES.ORG_CONTRACT_AND_SEAT,
        EMAIL_BUDGET_MS.JOB,
      );
    } catch (err) {
      console.error(
        `[expire-contracts] Email dispatch failed for contract ${contractId}:`,
        err,
      );
    }
  }
}

/** How long auto-renew owns an un-renewed autoRenew contract before expiry may take it. */
const AUTO_RENEW_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * The expiry cohort and claim filter: ACTIVE contracts ended by `asOf`, minus
 * autoRenew contracts auto-renew has not stamped yet and that ended inside the grace.
 */
export function expiryCohortWhere(asOf: Date): Prisma.ContractWhereInput {
  return {
    status: "ACTIVE",
    effectiveTo: { lte: asOf, not: null },
    NOT: {
      autoRenew: true,
      autoRenewedAt: null,
      effectiveTo: { gt: new Date(asOf.getTime() - AUTO_RENEW_GRACE_MS) },
    },
  };
}

/** Ticker idle probe: the cohort at `now` covers any window start at or before it. */
export async function hasExpireContractsWork(
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
): Promise<boolean> {
  if (outOfTime()) return true;
  const row = await db.contract.findFirst({
    where: expiryCohortWhere(now),
    select: { id: true },
  });
  return row !== null;
}

// fail-closed: expiry withdraws the sponsorship the checkout resolver reads.
export async function runExpireContracts(opts: {
  limit?: number;
  windowStart?: Date;
}): Promise<ExpireStats> {
  return withCronLock(
    "expire-contracts",
    { failMode: "closed" },
    ({ signal }) => expireContracts({ ...opts, signal }),
  );
}

async function expireContracts(opts: {
  limit?: number;
  windowStart?: Date;
  signal: AbortSignal;
}): Promise<ExpireStats> {
  const stats: ExpireStats = { scanned: 0, expired: 0, assignmentsClosed: 0 };
  const now = new Date();

  // Oldest first; a claimed row leaves the cohort. Null effectiveTo never expires.
  const cohort = expiryCohortWhere(opts.windowStart ?? now);
  const due = await prisma.contract.findMany({
    where: cohort,
    orderBy: { effectiveTo: "asc" },
    take: opts.limit,
    select: {
      id: true,
      organizationId: true,
      effectiveTo: true,
      paymentTermsDays: true,
      organization: { select: { name: true, status: true } },
    },
  });
  stats.scanned = due.length;
  const failures = createRunFailureReporter("jobs");

  for (const c of due) {
    if (opts.signal.aborted) break;
    // #1132 — 01-concurrency-and-idempotency.md states each nightly lifecycle
    // cron runs Serializable; no isolation level was passed, so this ran at
    // READ COMMITTED. The CAS claim below is the real correctness guard, but
    // the documented behaviour should be true of the code.
    //
    // Raising the isolation level introduces P2034: a concurrent write can
    // abort the transaction, and an unretried abort would throw out of the
    // whole loop and leave every later contract unprocessed until tomorrow.
    // withSerializableRetry retries ONLY P2034, so business rejections still
    // propagate. `claimed` is returned rather than mutating stats inside the
    // callback — a retried callback would otherwise double-count.
    let claimed;
    try {
      claimed = await withSerializableRetry(() =>
        prisma.$transaction(
          async (tx) => {
            // Conditional update — claim the row only if still ACTIVE so two
            // cron replicas don't double-process. Doubles as the distributed
            // lock; loser sees `claim.count === 0` and skips.
            const claim = await tx.contract.updateMany({
              where: { id: c.id, ...cohort },
              data: { status: "EXPIRED" },
            });
            if (claim.count === 0) {
              return {
                expired: false,
                licence: null,
                assignmentsClosed: 0,
                stagedBells: [] as StagedTrigger[],
                stagedEmails: [] as StagedEmail[],
              };
            }
            // Before the seats close: a per-person fee counts them.
            const licence = await settleExpiredLicence(tx, c);
            // #1846 SM-C14 — the same seat close the manual TERMINATED/EXPIRED
            // PATCH runs: programs → EXPIRED, ACTIVE and PAUSED seats → CLOSED
            // through the assignment CAS, in-period seats end now, billed seats
            // released, one audit row per seat. History (engagementsUsed,
            // UsageLedgerEntry) stays queryable because nothing is deleted.
            const assignmentsClosed = await closeContractSeats(tx, {
              contractId: c.id,
              organizationId: c.organizationId,
              actorOrgMembershipId: null,
              contractStatus: "EXPIRED",
              now,
            });

            await tx.orgAuditLog.create({
              data: {
                organizationId: c.organizationId,
                actorOrgMembershipId: null,
                targetOrgMembershipId: null,
                category: "CONTRACT",
                action: AUDIT_ACTIONS.CONTRACT.CONTRACT_EXPIRED,
                description: `Contract auto-expired${c.effectiveTo ? ` (ended ${formatAuditDate(c.effectiveTo)})` : ""}`,
                details: {
                  contractId: c.id,
                  effectiveTo: c.effectiveTo?.toISOString() ?? null,
                },
              },
            });

            const { stagedBells, stagedEmails } =
              await stageExpiredContractNotifications(tx, c);

            return {
              expired: true,
              licence,
              assignmentsClosed,
              stagedBells,
              stagedEmails,
            };
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );
    } catch (err) {
      // Left ACTIVE for the next run; its term has ended for bookings already.
      failures.add("expire-contracts", err, { contractId: c.id });
      console.error(`[expire-contracts] Failed for contract ${c.id}:`, err);
      continue;
    }

    if (claimed.expired) {
      stats.expired += 1;
      await notifyExpiredContract(
        c.id,
        claimed.stagedBells,
        claimed.stagedEmails,
      );
      await announceSettledLicence(c.organizationId, claimed.licence);
    }
    stats.assignmentsClosed += claimed.assignmentsClosed;
  }

  failures.flush();
  return stats;
}
