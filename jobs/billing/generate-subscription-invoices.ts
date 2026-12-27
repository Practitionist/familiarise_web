/**
 * Cron: generate BillingSubscription-driven invoices.
 *
 * Schedule: the ticker's daily window from 03:00 UTC, in `limit`-sized slices.
 * Scope: every `BillingSubscription` with `nextInvoiceAt <= windowStart`
 * (or now for a manual run), so a later slice never bills a newly due cycle.
 *
 * Concurrency:
 *   Each due subscription is handled inside a Serializable `$transaction`.
 *   The claim step is a conditional `updateMany` that only advances
 *   `nextInvoiceAt` if it's still `<= now` and the priced terms are still the
 *   row's (`licenceTermsAsRead`) — this doubles as the
 *   distributed lock: two cron replicas (or a retried invocation) race
 *   on the UPDATE, exactly one wins, the loser's `claimed.count === 0`
 *   and it silently skips. All three side-effects
 *   (invoice create + cycle advance + issue journal) commit
 *   together so a crash mid-way cannot produce a duplicate invoice on
 *   the next run.
 *
 * A period is billed less any days already on an invoice. A term that is over
 * is billed for what is left of it, whether or not the renewal or expiry job has
 * reached it first (`settleEndedTerm`).
 *
 * IRP upload is handled by the separate `irp-uploader.ts` cron.
 */

import prisma from "@/lib/prisma";
import { istDayOfMonth } from "@/lib/compliance/ist-period";
import { createRunReport } from "@/lib/email/send-report";
import { notifyIssuedOrgInvoice } from "@/lib/payments/billing/create-org-invoice";
import { billableLicenceContractWhere } from "@/lib/payments/billing/invoice-bookings-release";
import { licencePlaces } from "@/lib/payments/billing/licence-places";
import {
  licenceFeePaise,
  licenceTermsAsRead,
  mintLicenceInvoice,
} from "@/lib/payments/billing/licence-invoice";
import {
  announceSettledLicence,
  readUsedLicence,
  settleEndedTerm,
  usedLicence,
  type LicenceSubscription,
  type SettledLicence,
} from "@/lib/payments/billing/used-licence";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { supplierStateCode } from "@/lib/payments/billing/consumer-invoice";
import {
  GST_UNREGISTERED_SKIP,
  reportConfigSkip,
} from "@/lib/cron/config-skip";
import { platformSupplierForJob } from "@/lib/pdf/supplier";
import { BILLABLE_ORG_STATUSES } from "@/lib/enterprise/org-status";
import { notifyOrgLicenseRenewalUpcoming } from "@/lib/novu/org-workflows";
import { sendOrgOperationalEmail } from "@/lib/email/senders/money";
import { getAppUrl } from "@/lib/url";
import { Prisma } from "@prisma/client";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";

// Reminder fires when nextInvoiceAt is within this many days. Once
// per cycle (gated by BillingSubscription.renewalReminderSentAt).
const RENEWAL_REMINDER_WINDOW_DAYS = 7;

/** A contract billed and reminded at `now`: active and in term, on an organisation that is not suspended. */
function billedContractWhere(now: Date): Prisma.ContractWhereInput {
  return {
    organization: { status: { in: BILLABLE_ORG_STATUSES } },
    ...billableLicenceContractWhere(now),
  };
}

/**
 * Subscriptions due by `asOf` on a contract still billed, and those whose term
 * ran out by then on an organisation still billed.
 */
function dueSubscriptionWhere(
  asOf: Date,
  now: Date,
): Prisma.BillingSubscriptionWhereInput {
  return {
    OR: [
      { nextInvoiceAt: { lte: asOf }, contract: billedContractWhere(now) },
      {
        contract: {
          organization: { status: { in: BILLABLE_ORG_STATUSES } },
          status: { in: ["ACTIVE", "EXPIRED"] },
          effectiveTo: { lte: asOf < now ? asOf : now },
        },
      },
    ],
  };
}

/**
 * The end of a term that ran out, while days before it are still open; null for
 * a licence in force, one already billed to its end, and one ended by hand.
 */
function openTermEnd(
  sub: {
    currentCycleStart: Date;
    endsAt: Date | null;
    contract: { effectiveTo?: Date | null };
  },
  now: Date,
): Date | null {
  const end = sub.contract.effectiveTo;
  if (!end || end > now) return null;
  if (sub.endsAt && sub.endsAt < end) return null;
  return sub.currentCycleStart < end ? end : null;
}

/** Unreminded subscriptions renewing within the window, on a contract still billed. */
function renewalReminderWhere(now: Date): Prisma.BillingSubscriptionWhereInput {
  const horizon = new Date(now);
  horizon.setDate(horizon.getDate() + RENEWAL_REMINDER_WINDOW_DAYS);
  return {
    renewalReminderSentAt: null,
    nextInvoiceAt: { gt: now, lte: horizon },
    contract: billedContractWhere(now),
  };
}

export interface GenerateSubscriptionInvoicesResult {
  generated: number;
  skipped: number;
  failed: number;
  remindersSent: number;
  remaining: number;
}

/** `limit` caps the invoice claims attempted and, separately, the reminders sent. */
export async function runGenerateSubscriptionInvoices(opts: {
  limit?: number;
  windowStart?: Date;
}): Promise<GenerateSubscriptionInvoicesResult> {
  return withCronLock(
    "generate-subscription-invoices",
    { failMode: "closed", ttlMs: LONG_JOB_TTL_MS },
    ({ signal }) => generateSubscriptionInvoices(opts, signal),
  );
}

async function generateSubscriptionInvoices(
  opts: { limit?: number; windowStart?: Date },
  signal: AbortSignal,
): Promise<GenerateSubscriptionInvoicesResult> {
  const failures = createRunFailureReporter("jobs");
  const notices = createRunReport();
  const now = new Date();
  const asOf = opts.windowStart ?? now;
  const remindersSent = await sendRenewalReminders(
    now,
    opts.limit,
    signal,
    failures,
  );

  const found = await prisma.billingSubscription.findMany({
    where: dueSubscriptionWhere(asOf, now),
    include: {
      contract: {
        include: {
          organization: {
            select: {
              id: true,
              name: true,
              slug: true,
              invoiceNumberPrefix: true,
              requiresPO: true,
              dataResidencyRegion: true,
            },
          },
        },
      },
      billingAccount: true,
    },
    orderBy: { nextInvoiceAt: "asc" },
  });
  // A term billed to its end stays ended for good, so it is not work.
  const dueSubs = found.filter(
    (sub) =>
      !sub.contract.effectiveTo ||
      sub.contract.effectiveTo > now ||
      openTermEnd(sub, now) !== null,
  );

  let generated = 0;
  let skipped = 0;
  const heldForPo: { organizationId: string; invoiceNumber: string }[] = [];
  const heldForAddress: { organizationId: string; invoiceNumber: string }[] =
    [];
  let failed = 0;
  let attempted = 0;
  let visited = 0;

  // No GST invoice while unregistered; a malformed or wrong-state GSTIN throws
  // here so no invoice in the run is issued under an ambiguous state.
  if (!platformSupplierForJob()) {
    reportConfigSkip("generate-subscription-invoices", GST_UNREGISTERED_SKIP);
    failures.flush();
    return {
      generated: 0,
      skipped: 0,
      failed: 0,
      remindersSent,
      remaining: dueSubs.length,
    };
  }
  const supplierState = supplierStateCode();

  for (const sub of dueSubs) {
    if (signal.aborted) break;
    if (opts.limit !== undefined && attempted >= opts.limit) break;
    visited += 1;
    const termEnd = openTermEnd(sub, now);
    let owes: boolean;
    try {
      owes = await owesLicence(sub, termEnd ?? sub.currentCycleEnd);
    } catch (err) {
      failed++;
      await reportSubscriptionFailure(failures, sub, err, undefined);
      continue;
    }
    // Nothing to charge: its days stay open, and it takes no claim from the limit.
    if (!owes) {
      console.warn(
        `[cron] Skipping subscription ${sub.id} with non-positive subtotal`,
      );
      skipped++;
      continue;
    }
    if (termEnd) {
      attempted += 1;
      try {
        const settled = await billEndedTerm(sub, termEnd);
        if (settled?.invoice) generated++;
        else skipped++;
        await announceSettledLicence(
          sub.contract.organization.id,
          settled,
          notices,
        );
      } catch (err) {
        failed++;
        await reportSubscriptionFailure(failures, sub, err, undefined);
      }
      continue;
    }

    // Advance cycle once — compute outside the tx for a stable target.
    const nextStart = sub.currentCycleEnd;
    const nextEnd = nextPeriodEnd(
      nextStart,
      sub.cycle,
      istDayOfMonth(sub.startsAt),
    );

    // #1401 — held outside the transaction so the P2002 handler below can name
    // the number that collided; the value is only meaningful once the claim has
    // been won and the counter reserved.
    let competingInvoiceNumber: string | undefined;

    attempted += 1;
    try {
      // Retried on a conflict with a place that ends while its days are read.
      const result = await withSerializableRetry(() =>
        prisma.$transaction(
          async (tx) => {
            // Claim: advance nextInvoiceAt atomically. Only one worker
            // can win this UPDATE because we gate on the pre-update value.
            const claimed = await tx.billingSubscription.updateMany({
              where: {
                id: sub.id,
                nextInvoiceAt: { lte: asOf },
                // A seat change, re-price, contract swap or suspension since the read
                // matches zero rows; the next run bills the terms as they stand then.
                ...licenceTermsAsRead(sub),
                contract: billedContractWhere(now),
              },
              data: {
                currentCycleStart: nextStart,
                currentCycleEnd: nextEnd,
                nextInvoiceAt: nextEnd,
                // New cycle, new reminder window — clear the gate so
                // the upcoming-renewal Novu fires once before nextEnd.
                renewalReminderSentAt: null,
              },
            });
            if (claimed.count === 0) {
              return { claimed: false as const };
            }

            // Days raised by hand are not billed again; the period still passes.
            const used = await readUsedLicence(tx, sub, sub.currentCycleEnd);
            if (!used?.subtotalPaise)
              return { claimed: true as const, covered: true as const };

            const invoice = await mintLicenceInvoice(tx, {
              org: sub.contract.organization,
              billingAccountId: sub.billingAccountId,
              contractId: sub.contract.id,
              paymentTermsDays: sub.contract.paymentTermsDays,
              lines: used.lines,
              cycleStart: sub.currentCycleStart,
              cycleEnd: sub.currentCycleEnd,
              supplierStateCode: supplierState,
              onNumber: (invoiceNumber) => {
                competingInvoiceNumber = invoiceNumber;
              },
            });
            return { claimed: true as const, ...invoice };
          },
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          },
        ),
      );

      if (result.claimed && "covered" in result) {
        skipped++;
      } else if (result.claimed && result.heldFor) {
        generated++;
        (result.heldFor === "po" ? heldForPo : heldForAddress).push({
          organizationId: sub.contract.organization.id,
          invoiceNumber: result.invoiceNumber,
        });
      } else if (result.claimed) {
        generated++;
        await notifyIssuedOrgInvoice(
          getAppUrl(),
          sub.contract.organization.id,
          {
            invoiceId: result.invoiceId,
            invoiceNumber: result.invoiceNumber,
            totalPaise: result.totalPaise,
            dueDate: result.dueDate,
            orgName: sub.contract.organization.name,
          },
        );
      } else {
        console.log(
          `[cron] Subscription ${sub.id} already claimed by another worker, skipping`,
        );
        skipped++;
      }
    } catch (err) {
      failed++;
      await reportSubscriptionFailure(
        failures,
        sub,
        err,
        competingInvoiceNumber,
      );
    }
  }

  // One row per run; ops issues each DRAFT with a PO from the admin console.
  if (heldForPo.length > 0) {
    await recordSystemEventSafe({
      category: "INVOICE",
      severity: "WARN",
      message: `SUBSCRIPTION_PO_NOT_COVERED: ${heldForPo.length} subscription invoice(s) held as DRAFT because no active purchase order covers them`,
      context: { invoices: heldForPo.slice(0, 50) },
    });
  }
  if (heldForAddress.length > 0) {
    await recordSystemEventSafe({
      category: "INVOICE",
      severity: "WARN",
      message: `SUBSCRIPTION_ADDRESS_MISSING: ${heldForAddress.length} subscription invoice(s) held as DRAFT because the organisation has no complete registered address`,
      context: { invoices: heldForAddress.slice(0, 50) },
    });
  }

  failures.flush();
  notices.flush();
  console.log(
    `[cron] generate-subscription-invoices: ${generated} invoices, ${skipped} skipped, ${failed} failed, ${remindersSent} renewal reminders`,
  );
  return {
    generated,
    skipped,
    failed,
    remindersSent,
    remaining: dueSubs.length - visited,
  };
}

/**
 * Whether the days up to `end` cost anything. On a per-person licence the count
 * alone can't say: a place may have ended, or be past its end and still counted.
 */
async function owesLicence(
  sub: LicenceSubscription,
  end: Date,
): Promise<boolean> {
  if (sub.model === "FLAT_FEE") return licenceFeePaise(sub) > 0;
  const used = await readUsedLicence(prisma, sub, end);
  // Days all on an invoice still let the period pass while people are counted.
  return used ? used.subtotalPaise > 0 : licenceFeePaise(sub) > 0;
}

/** Bills what is left of a term that is over; null when another run or change got there. */
async function billEndedTerm(
  sub: {
    id: string;
    contractId: string;
    contract: { organization: { id: string }; paymentTermsDays: number };
  },
  end: Date,
): Promise<SettledLicence | null> {
  try {
    return await withSerializableRetry(() =>
      prisma.$transaction(
        async (tx) => {
          const live = await tx.billingSubscription.findUnique({
            where: { id: sub.id },
          });
          if (
            live?.contractId !== sub.contractId ||
            live.currentCycleStart >= end
          ) {
            return null;
          }
          return settleEndedTerm(tx, {
            organizationId: sub.contract.organization.id,
            sub: live,
            paymentTermsDays: sub.contract.paymentTermsDays,
            end,
            ends: true,
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
  } catch (err) {
    if (err instanceof OpsRefusal && err.code === "LICENCE_BILL_CHANGED") {
      return null;
    }
    throw err;
  }
}

/**
 * Unique-number collision (two parallel workers computed the same invoiceNumber
 * while their claim-UPDATE was still in flight) is the one failure worth an
 * alert of its own; the cron is idempotent on its next run.
 */
async function reportSubscriptionFailure(
  failures: RunFailureReporter,
  sub: { id: string; contract: { organization: { id: string } } },
  err: unknown,
  competingInvoiceNumber: string | undefined,
): Promise<void> {
  if (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === "P2002"
  ) {
    console.warn(
      `[cron] Duplicate invoiceNumber for subscription ${sub.id}; will retry next run`,
    );
    // #1401 — no number burns: the counter reservation runs inside the same
    // Serializable transaction, so the collision rolls the sequence back with
    // it. A repeating collision means the claim UPDATE stopped serialising the
    // workers, which is worth waking someone for.
    failures.add(
      "generate-subscription-invoices.duplicate-number",
      err,
      { subscriptionId: sub.id, competingInvoiceNumber },
      { level: "error" },
    );
    // One capture, not two: the durable row goes through recordSystemEvent,
    // awaited so `$disconnect()` at the end of `main` cannot lose it.
    await recordSystemEventSafe({
      organizationId: sub.contract.organization.id,
      category: "INVOICE",
      severity: "ERROR",
      message: `Duplicate invoice number on subscription ${sub.id}: ${err.message}`,
      context: {
        subscriptionId: sub.id,
        competingInvoiceNumber,
        errorMessage: err.message,
      },
    });
    return;
  }
  failures.add("generate-subscription-invoices", err, {
    subscriptionId: sub.id,
  });
  console.error(
    `[cron] Failed to generate invoice for subscription ${sub.id}:`,
    err,
  );
}

async function sendRenewalReminders(
  now: Date,
  limit: number | undefined,
  signal: AbortSignal,
  failures: RunFailureReporter,
): Promise<number> {
  const due = await prisma.billingSubscription.findMany({
    where: renewalReminderWhere(now),
    include: {
      contract: {
        include: {
          organization: { select: { id: true, name: true } },
        },
      },
    },
    orderBy: { nextInvoiceAt: "asc" },
    take: limit,
  });

  let sent = 0;
  for (const sub of due) {
    if (signal.aborted) break;
    // Before the claim, so a read that fails leaves the reminder to the next run.
    let expectedTotalPaise: number;
    try {
      const end = sub.currentCycleEnd;
      const places = await licencePlaces(prisma, sub, end);
      expectedTotalPaise =
        usedLicence(sub, end, [], places)?.subtotalPaise ?? 0;
    } catch (err) {
      failures.add("renewal-reminder", err, { subscriptionId: sub.id });
      console.error(`[cron] renewal total failed for sub ${sub.id}:`, err);
      continue;
    }

    const daysUntilRenewal = Math.max(
      0,
      Math.ceil(
        (sub.nextInvoiceAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000),
      ),
    );

    // Claimed before it is sent, so a crash never sends it twice, and only while the
    // date and price it states are still the row's; the next run reminds of new ones.
    const claimed = await prisma.billingSubscription.updateMany({
      where: {
        id: sub.id,
        renewalReminderSentAt: null,
        nextInvoiceAt: sub.nextInvoiceAt,
        ...licenceTermsAsRead(sub),
        contract: billedContractWhere(now),
      },
      data: { renewalReminderSentAt: now },
    });
    if (claimed.count === 0) continue;

    try {
      const orgId = sub.contract.organization.id;
      const dashboardUrl = `${getAppUrl()}/dashboard/organization/${orgId}/billing?tab=licence`;
      const ownerRows = prisma.orgMembership?.findMany
        ? await prisma.orgMembership.findMany({
            where: {
              organizationId: orgId,
              status: "ACTIVE",
              role: "OWNER",
            },
            select: { userId: true },
          })
        : [];
      await Promise.all([
        Promise.resolve(
          notifyOrgLicenseRenewalUpcoming(orgId, {
            orgName: sub.contract.organization.name,
            cycle: sub.cycle,
            renewalDate: sub.nextInvoiceAt.toISOString(),
            daysUntilRenewal,
            expectedTotalPaise,
            currency: "INR",
            dashboardUrl,
          }),
        ).catch((err) => {
          console.error("[cron] notifyOrgLicenseRenewalUpcoming failed:", err);
          return [];
        }),
        Promise.resolve(
          sendOrgOperationalEmail({
            recipientUserIds: ownerRows.map((r) => r.userId),
            organizationId: orgId,
            orgName: sub.contract.organization.name,
            kind: "LICENSE_RENEWAL_UPCOMING",
            expectedTotalPaise,
            currency: "INR",
            renewalDate: sub.nextInvoiceAt,
            daysUntilRenewal,
            cycle: sub.cycle,
            actionUrl: dashboardUrl,
          }),
        ).catch((err) => {
          console.error("[cron] sendOrgOperationalEmail failed:", err);
        }),
      ]);
      sent++;
    } catch (err) {
      // Novu non-throwing already, but belt-and-braces — the claim
      // already committed so re-running won't double-send.
      console.error(
        `[cron] renewal-upcoming notify failed for sub ${sub.id}:`,
        err,
      );
    }
  }
  return sent;
}
