/**
 * Cron: generate BillingSubscription-driven invoices — REAL (Issue #681).
 *
 * Schedule: the ticker's daily window from 03:00 UTC, in `limit`-sized slices.
 * Scope: every `BillingSubscription` with `nextInvoiceAt <= windowStart`
 * (or now for a manual run), so a later slice never bills a newly due cycle.
 *
 * Concurrency:
 *   Each due subscription is handled inside a Serializable `$transaction`.
 *   The claim step is a conditional `updateMany` that only advances
 *   `nextInvoiceAt` if it's still `<= now` and the priced terms are still the
 *   row's (`termsAsRead`) — this doubles as the
 *   distributed lock: two cron replicas (or a retried invocation) race
 *   on the UPDATE, exactly one wins, the loser's `claimed.count === 0`
 *   and it silently skips. All three side-effects
 *   (invoice create + cycle advance + issue journal) commit
 *   together so a crash mid-way cannot produce a duplicate invoice on
 *   the next run.
 *
 * For each due subscription:
 *   1. Compute the invoice amount (flatFeePaise for FLAT_FEE, or
 *      activeSeatCount × ratePerSeatPaise for PER_SEAT).
 *   2. Atomically claim the subscription by advancing `nextInvoiceAt`
 *      from `<= now` to the next cycle end.
 *   3. Create an OrganizationInvoice with GST breakdown (stubbed via
 *      lib/compliance/gst.ts).
 *
 * IRP upload is handled by the separate `irp-uploader.ts` cron.
 */

import prisma from "@/lib/prisma";
import { orgBuyerCountry } from "@/lib/compliance/gst";
import { generateOrgInvoiceNumber } from "@/lib/payments/billing/invoice-numbering";
import { postInvoiceIssuedJournal } from "@/lib/payments/billing/org-invoice-journal";
import { notifyIssuedOrgInvoice } from "@/lib/payments/billing/create-org-invoice";
import { drawCoveringPurchaseOrder } from "@/lib/payments/billing/purchase-order-draw";
import { billableLicenceContractWhere } from "@/lib/payments/billing/invoice-bookings-release";
import {
  buyerAddressComplete,
  orgInvoiceGst,
  snapshotInvoiceParties,
} from "@/lib/payments/billing/invoice-parties";
import { lutNumberForSupply } from "@/lib/compliance/lut";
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
import {
  type BillingCycle,
  OrgInvoiceStatus,
  Prisma,
  type SubscriptionModel,
} from "@prisma/client";
import { withCronLock, LONG_JOB_TTL_MS } from "@/lib/cron/with-cron-lock";
import { dispatchInvoiceIssued } from "@/lib/payments/billing/invoice-issued-event";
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

/** Subscriptions due by `asOf` on a contract still billed. */
function dueSubscriptionWhere(
  asOf: Date,
  now: Date,
): Prisma.BillingSubscriptionWhereInput {
  return {
    nextInvoiceAt: { lte: asOf },
    contract: billedContractWhere(now),
  };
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

/** The terms an invoice or a reminder is priced from, as the run read them. */
function termsAsRead(sub: {
  contractId: string;
  model: SubscriptionModel;
  cycle: BillingCycle;
  flatFeePaise: number | null;
  ratePerSeatPaise: number | null;
  activeSeatCount: number;
  currentCycleStart: Date;
  currentCycleEnd: Date;
}): Prisma.BillingSubscriptionWhereInput {
  return {
    contractId: sub.contractId,
    model: sub.model,
    cycle: sub.cycle,
    flatFeePaise: sub.flatFeePaise,
    ratePerSeatPaise: sub.ratePerSeatPaise,
    activeSeatCount: sub.activeSeatCount,
    currentCycleStart: sub.currentCycleStart,
    currentCycleEnd: sub.currentCycleEnd,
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
  const now = new Date();
  const asOf = opts.windowStart ?? now;
  const remindersSent = await sendRenewalReminders(now, opts.limit, signal);

  const dueSubs = await prisma.billingSubscription.findMany({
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
    const subtotal =
      sub.model === "FLAT_FEE"
        ? (sub.flatFeePaise ?? 0)
        : (sub.ratePerSeatPaise ?? 0) * sub.activeSeatCount;
    if (subtotal <= 0) {
      console.warn(
        `[cron] Skipping subscription ${sub.id} with non-positive subtotal`,
      );
      skipped++;
      continue;
    }

    // Advance cycle once — compute outside the tx for a stable target.
    const nextStart = sub.currentCycleEnd;
    const nextEnd = nextPeriodEnd(nextStart, sub.cycle);

    // #1401 — held outside the transaction so the P2002 handler below can name
    // the number that collided; the value is only meaningful once the claim has
    // been won and the counter reserved.
    let competingInvoiceNumber: string | undefined;

    attempted += 1;
    try {
      const result = await prisma.$transaction(
        async (tx) => {
          // Claim: advance nextInvoiceAt atomically. Only one worker
          // can win this UPDATE because we gate on the pre-update value.
          const claimed = await tx.billingSubscription.updateMany({
            where: {
              id: sub.id,
              nextInvoiceAt: { lte: asOf },
              // A seat change, re-price, contract swap or suspension since the read
              // matches zero rows; the next run bills the terms as they stand then.
              ...termsAsRead(sub),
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

          // One read of the buyer for the tax heads and the copy on the invoice.
          const parties = await snapshotInvoiceParties(
            tx,
            sub.contract.organization.id,
          );
          // The GST, the LUT, the number's fiscal year and the issue date are judged at
          // this instant; the run's own clock can be on the other side of midnight.
          const issuedAt = new Date();
          const dueDate = new Date(issuedAt);
          dueDate.setDate(dueDate.getDate() + sub.contract.paymentTermsDays);

          // Per-org sequential number — atomic counter reservation.
          const { invoiceNumber, fiscalYear } = await generateOrgInvoiceNumber(
            tx,
            {
              id: sub.contract.organization.id,
              slug: sub.contract.organization.slug,
              invoiceNumberPrefix:
                sub.contract.organization.invoiceNumberPrefix,
            },
            issuedAt,
          );
          competingInvoiceNumber = invoiceNumber;

          const gst = orgInvoiceGst({
            subtotalPaise: subtotal,
            parties,
            org: sub.contract.organization,
            supplierStateCode: supplierState,
            now: issuedAt,
          });

          // An org that requires a PO gets a DRAFT for an admin to issue with one.
          const purchaseOrderId = sub.contract.organization.requiresPO
            ? await drawCoveringPurchaseOrder(tx, {
                organizationId: sub.contract.organization.id,
                amountPaise: gst.totalPaise,
                now: issuedAt,
              })
            : null;
          const poCovered =
            !sub.contract.organization.requiresPO || purchaseOrderId !== null;
          const buyerCountry = orgBuyerCountry(sub.contract.organization);
          const addressComplete = buyerAddressComplete(parties, buyerCountry);
          const issue = poCovered && addressComplete;

          const invoice = await tx.organizationInvoice.create({
            data: {
              billingAccountId: sub.billingAccountId,
              organizationId: sub.contract.organization.id,
              contractId: sub.contractId,
              purchaseOrderId,
              invoiceNumber,
              fiscalYear,
              status: issue ? OrgInvoiceStatus.ISSUED : OrgInvoiceStatus.DRAFT,
              subtotalPaise: gst.subtotalPaise,
              igstPaise: gst.igstPaise,
              cgstPaise: gst.cgstPaise,
              sgstPaise: gst.sgstPaise,
              totalPaise: gst.totalPaise,
              hsnCode: gst.hsnCode,
              // B2B place of supply is the buyer's state, or 96 for an export; an unknown
              // state stays unknown, and the issue splits the heads once it exists.
              placeOfSupply:
                buyerCountry !== "IN" || parties.buyerStateCode
                  ? gst.placeOfSupply
                  : null,
              isReverseCharge: gst.reverseCharge,
              lutNumber: lutNumberForSupply(gst.reason, issuedAt),
              ...parties,
              lineItems: {
                create: [
                  {
                    position: 0,
                    description:
                      sub.model === "FLAT_FEE"
                        ? "Enterprise license flat fee"
                        : `Per-seat license × ${sub.activeSeatCount} seats`,
                    quantity:
                      sub.model === "PER_SEAT" ? sub.activeSeatCount : 1,
                    unitPricePaise:
                      sub.model === "FLAT_FEE"
                        ? (sub.flatFeePaise ?? 0)
                        : (sub.ratePerSeatPaise ?? 0),
                  },
                ],
              },
              issuedAt: issue ? issuedAt : null,
              dueDate,
              billingCycleStart: sub.currentCycleStart,
              billingCycleEnd: sub.currentCycleEnd,
              autoGenerated: true,
            },
          });
          if (!issue) {
            return {
              claimed: true as const,
              issued: false as const,
              heldFor: poCovered ? ("address" as const) : ("po" as const),
              invoiceId: invoice.id,
              invoiceNumber,
              totalPaise: gst.totalPaise,
            };
          }
          // A licence fee is billed once, so its GST is booked here and nowhere else.
          await postInvoiceIssuedJournal(tx, invoice.id);

          await dispatchInvoiceIssued(tx, sub.contract.organization.id, {
            invoiceId: invoice.id,
            invoiceNumber,
            totalPaise: gst.totalPaise,
            dueDate,
            purchaseOrderId,
            contractId: sub.contract.id,
          });

          return {
            claimed: true as const,
            issued: true as const,
            invoiceId: invoice.id,
            invoiceNumber,
            totalPaise: gst.totalPaise,
            dueDate,
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      );

      if (result.claimed && !result.issued) {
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
    const expectedTotalPaise =
      sub.model === "FLAT_FEE"
        ? (sub.flatFeePaise ?? 0)
        : (sub.ratePerSeatPaise ?? 0) * sub.activeSeatCount;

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
        ...termsAsRead(sub),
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
