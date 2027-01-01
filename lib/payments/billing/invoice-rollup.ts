/**
 * #771 / #749 — INVOICE accrual rollup.
 *
 * INVOICE_ACCRUAL PaymentLegs accrue per booking, but nothing rolled them into
 * an OrganizationInvoice (the "Generate invoice" button 404'd and manual create
 * orphaned the legs — so NET-30/60 orgs were never actually billed). This
 * gathers an org's unbilled accruals into one OrganizationInvoice with a line
 * per booking, computes GST, and stamps `Payment.billableToOrgInvoiceId` so the
 * next run can't double-bill.
 *
 * Reused by the cycle-close cron (`jobs/billing/settle-invoice-accruals.ts`)
 * and the "Generate invoice" action. The booking already debited ORG_RECEIVABLE
 * in the double-entry ledger at accrual time; the receivable clears when the
 * org pays the invoice (see `handleOrgPaymentSuccess`). Overage CHARGE_ORG
 * rollup is added once the overage writer lands (#715).
 */
import { addIstDays } from "@/lib/compliance/ist-period";
import prisma from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { orgBuyerCountry } from "@/lib/compliance/gst";
import { numericStateCode } from "@/lib/compliance/state-codes";
import { lutNumberForSupply } from "@/lib/compliance/lut";
import { recordSystemError } from "@/lib/enterprise/system-events";
import {
  completeInvoiceIssue,
  type InvoiceCreditTaken,
} from "@/lib/payments/billing/invoice-credit";
import { attemptSettledInvoiceNotices } from "@/lib/payments/billing/org-invoice-settlement";
import { notifyOrgInvoiceIssued } from "@/lib/novu/org-workflows";
import { attemptTrigger, type StagedTrigger } from "@/lib/novu";
import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import { attemptStaged } from "@/lib/email/send-to-recipients";
import {
  MONEY_EMAIL_TYPES,
  stageOrgBillingEmail,
  type OrgBillingEmailArgs,
} from "@/lib/email/senders/money";
import { reportSentryError } from "@/lib/observability/report";
import { getAppUrl } from "@/lib/url";
import { numberForNewInvoice } from "./invoice-numbering";
import { supplierStateCode } from "./consumer-invoice";
import { platformSupplierForJob } from "@/lib/pdf/supplier";
import { INVOICE_ACCRUAL_SOURCES } from "./invoice-bookings-release";
import { transitionOverage } from "./overage-transitions";
import { drawCoveringPurchaseOrder } from "./purchase-order-draw";
import {
  buyerAddressComplete,
  orgInvoiceGst,
  snapshotInvoiceParties,
} from "@/lib/payments/billing/invoice-parties";
import { realPaymentWhere } from "@/lib/payments/go-live";
import { prorate } from "@/lib/payments/utils/money";

export interface RollupResult {
  invoiceId: string | null;
  invoiceNumber: string | null;
  billedPaymentCount: number;
  subtotalPaise: number;
  totalPaise: number;
  /** Set when an org that requires a PO had none covering it, so the invoice stays DRAFT for an admin. */
  heldForPo?: boolean;
  /** Set when the org has no complete registered address, so the invoice stays DRAFT until it does. */
  heldForAddress?: boolean;
  /** Set when any export accrued at 0% under a LUT that is no longer valid: the invoice stays DRAFT, never issued at 0%. */
  heldForLut?: boolean;
  /** Set when a domestic org has no GST state, so nothing was billed. */
  skippedNoGstState?: boolean;
  /** Set while the platform is not GST-registered: no GST invoice is issued. */
  skippedUnregistered?: boolean;
}

const EMPTY: RollupResult = {
  invoiceId: null,
  invoiceNumber: null,
  billedPaymentCount: 0,
  subtotalPaise: 0,
  totalPaise: 0,
};

/**
 * The tax a booking's net accrual carries: the payment's own `taxAmountPaise`, scaled
 * down only when reversal legs have netted the accrual below its gross.
 */
function accruedTaxPaise(
  taxAmountPaise: number,
  legs: { amountPaise: number }[],
): number {
  const gross = legs.reduce((s, l) => s + Math.max(l.amountPaise, 0), 0);
  const net = legs.reduce((s, l) => s + l.amountPaise, 0);
  if (gross <= 0 || net <= 0) return 0;
  return net === gross
    ? taxAmountPaise
    : prorate(taxAmountPaise, net, gross, "round");
}

/**
 * Roll an org's unbilled INVOICE_ACCRUAL bookings into one OrganizationInvoice.
 * Returns an empty result when there is nothing to bill.
 */
export async function rollupOrgInvoiceAccruals(params: {
  organizationId: string;
  issueImmediately?: boolean;
  billingCycleStart?: Date | null;
  billingCycleEnd?: Date | null;
  /** Bookings from this moment on wait for the next invoice: the run's own cut-off, however late it reaches this organisation. */
  before?: Date;
}): Promise<RollupResult> {
  const { organizationId } = params;

  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: {
      id: true,
      name: true,
      slug: true,
      status: true,
      deletedAt: true,
      invoiceNumberPrefix: true,
      billingAccountId: true,
      dataResidencyRegion: true,
      paymentTermsDays: true,
      requiresPO: true,
      taxInfo: {
        select: { gstStateCode: true, gstin: true, hsnDefault: true },
      },
    },
  });
  if (!org?.billingAccountId) return EMPTY;
  // #1744 row 6 — a wound-down org is never billed again; DELETE refuses while
  // an accrual is still unbilled, so anything left here is settled history.
  if (org.status === "DEACTIVATED" || org.deletedAt) return EMPTY;

  // Unregistered skips; a set but malformed or wrong-state GSTIN throws before any tx opens.
  if (!platformSupplierForJob()) return { ...EMPTY, skippedUnregistered: true };
  const supplierState = supplierStateCode();

  // A domestic B2B invoice needs the buyer's state to pick its tax head.
  const buyerStateCode =
    org.taxInfo?.gstStateCode ?? numericStateCode(org.taxInfo?.gstin, null);
  const buyerCountry = orgBuyerCountry(org);
  if (buyerCountry === "IN" && !buyerStateCode) {
    return { ...EMPTY, skippedNoGstState: true };
  }

  // #1357 7.4 — orphaned overage events are collected in the tx and written
  // AFTER it commits. `recordSystemError` goes through the global client, so a
  // call fired from inside the Serializable block races its own transaction:
  // a P2034 abort (routine here — retried below) would
  // leave a SystemEvent naming an invoice that was rolled back, and the cron's
  // `prisma.$disconnect()` can cut an un-awaited insert off mid-flight.
  const orphanedOverages: Array<{
    overageEventId: string;
    invoiceId: string;
    invoiceNumber: string;
    paymentId: string;
  }> = [];

  // #813 — Serializable + in-tx read: the accrued read, invoice create and
  // billableToOrgInvoiceId stamp must be one atomic unit, else two concurrent
  // runs both read the same unstamped set and each issue a duplicate invoice.
  // Under Serializable the loser aborts (P2034) or reads the empty set after
  // the winner stamps.
  //
  // #1347 — retried, not skipped. A P2034 from a same-org rival is harmless to
  // retry (the winner stamped billableToOrgInvoiceId, so the next attempt reads
  // the empty set and returns EMPTY), but Postgres also aborts on a read-write
  // dependency with an unrelated writer touching Payment/OverageEvent — and
  // skipping THAT left the org unbilled until the next monthly cycle with only
  // a console.log to show for it. Exhausted retries surface as P2034 to the
  // caller, which reports rather than swallows.
  const outcome = await withSerializableRetry(() =>
    prisma.$transaction(
      async (tx) => {
        // A retried attempt must not inherit the discarded one's orphans.
        orphanedOverages.length = 0;

        // Unbilled accrued bookings: org-tagged, succeeded payments carrying an
        // INVOICE_ACCRUAL leg not yet attached to an invoice.
        const accrued = await tx.payment.findMany({
          where: {
            organizationId,
            billableToOrgInvoiceId: null,
            paymentStatus: "SUCCEEDED",
            // A tax invoice covers only supplies priced while registered.
            gstRegime: "REGISTERED",
            legs: {
              some: {
                source: { in: ["INVOICE_ACCRUAL", "OVERAGE_INVOICE_ACCRUAL"] },
              },
            },
            ...(params.before && { createdAt: { lt: params.before } }),
            // Once the moment is set, a practice booking not billed yet is never billed.
            ...realPaymentWhere(),
          },
          select: {
            id: true,
            taxAmountPaise: true,
            // Set on an overage accrual, the only child payment an invoice bills.
            parentPayment: { select: { id: true, taxAmountPaise: true } },
            // Bill the base accrual AND any CHARGE_ORG overage (#715) on the
            // booking, NET of refund reversal legs (#786 — refunds append
            // negative *_REVERSAL siblings instead of mutating the original).
            legs: {
              where: { source: { in: INVOICE_ACCRUAL_SOURCES } },
              select: { source: true, amountPaise: true },
            },
          },
        });
        if (accrued.length === 0) {
          return {
            result: EMPTY,
            notifyStaged: [] as StagedTrigger[],
            emailArgs: null as OrgBillingEmailArgs | null,
            settled: null,
          };
        }

        // The legs are tax-inclusive (they sum to Payment.amountPaise), so each line
        // carries the tax its booking already posted to GST_PAYABLE.
        const lines = accrued
          .map((p) => {
            const legsPaise = p.legs.reduce((s, l) => s + l.amountPaise, 0);
            const taxPaise = accruedTaxPaise(p.taxAmountPaise, p.legs);
            // A base no member paid: the tax of its price is on its booking's own line.
            const baseOf = p.legs.some((l) => l.source === "INVOICE_ACCRUAL")
              ? p.parentPayment
              : null;
            return {
              paymentId: p.id,
              description: baseOf
                ? `Session past the limit, not paid by the member (booking ${baseOf.id.slice(0, 8)})`
                : `Sponsored session (booking ${p.id.slice(0, 8)})`,
              quantity: 1,
              legsPaise,
              taxPaise,
              untaxed: (baseOf ?? p).taxAmountPaise === 0,
              unitPricePaise: legsPaise - taxPaise,
            };
          })
          // A fully-refunded-before-billing booking nets to ≤0 — keep it out of
          // the issued document; the payment is still stamped below so it never
          // re-enters a future rollup.
          .filter((l) => l.legsPaise > 0)
          .map((l, i) => ({ ...l, position: i }));
        const subtotal = lines.reduce((s, l) => s + l.unitPricePaise, 0);
        const legsTotal = lines.reduce((s, l) => s + l.legsPaise, 0);
        if (legsTotal <= 0) {
          return {
            result: EMPTY,
            notifyStaged: [] as StagedTrigger[],
            emailArgs: null as OrgBillingEmailArgs | null,
            settled: null,
          };
        }

        // One read of the buyer for the tax heads and the copy on the invoice.
        const parties = await snapshotInvoiceParties(tx, organizationId);
        const heldForAddress = !buyerAddressComplete(parties, buyerCountry);
        const issuedAt = new Date();

        // #1744 row 3 — the buyer GSTIN's first two digits are the place of
        // supply; an org that never filled its state still gets the right head.
        // The heads keep the tax each booking accrued, so an export charged IGST
        // before a LUT took effect stays taxed.
        const gst = orgInvoiceGst({
          subtotalPaise: subtotal,
          taxPaise: lines.reduce((s, l) => s + l.taxPaise, 0),
          parties,
          org,
          supplierStateCode: supplierState,
          hsnCode: org.taxInfo?.hsnDefault,
          now: issuedAt,
        });
        // One zero-rated booking puts the whole invoice under the LUT: quoted while
        // it is valid, held once it has lapsed, even beside bookings that paid IGST.
        const zeroRated = buyerCountry !== "IN" && lines.some((l) => l.untaxed);
        const lutNumber = zeroRated
          ? lutNumberForSupply("ZERO_RATED_EXPORT", issuedAt)
          : null;
        const heldForLut = zeroRated && lutNumber === null;

        // The invoice must equal the ORG_RECEIVABLE its bookings accrued, and
        // its heads must net exactly; a mis-totaled GST invoice is a filing defect.
        const taxParts = gst.igstPaise + gst.cgstPaise + gst.sgstPaise;
        if (
          gst.subtotalPaise !== subtotal ||
          gst.totalPaise !== gst.subtotalPaise + taxParts ||
          gst.totalPaise !== legsTotal
        ) {
          throw new Error(
            `Invoice total mismatch for org ${organizationId}: subtotal=${gst.subtotalPaise} (lineItems=${subtotal}) tax=${taxParts} total=${gst.totalPaise} accrued=${legsTotal}`,
          );
        }

        const dueDate = addIstDays(issuedAt, org.paymentTermsDays ?? 60);

        // A draft draws no purchase order and takes no number; its issue does.
        const mayIssue =
          (params.issueImmediately ?? true) && !heldForAddress && !heldForLut;
        const purchaseOrderId = mayIssue
          ? await drawCoveringPurchaseOrder(tx, {
              organizationId,
              amountPaise: gst.totalPaise,
              now: issuedAt,
            })
          : null;
        const heldForPo = mayIssue && org.requiresPO && !purchaseOrderId;
        const issueImmediately = mayIssue && !heldForPo;
        const { invoiceNumber, fiscalYear } = await numberForNewInvoice(
          tx,
          {
            id: org.id,
            slug: org.slug,
            invoiceNumberPrefix: org.invoiceNumberPrefix,
          },
          { issue: issueImmediately, at: issuedAt },
        );

        const invoice = await tx.organizationInvoice.create({
          data: {
            billingAccountId: org.billingAccountId!,
            organizationId,
            purchaseOrderId,
            invoiceNumber,
            fiscalYear,
            status: issueImmediately ? "ISSUED" : "DRAFT",
            subtotalPaise: gst.subtotalPaise,
            igstPaise: gst.igstPaise,
            cgstPaise: gst.cgstPaise,
            sgstPaise: gst.sgstPaise,
            totalPaise: gst.totalPaise,
            hsnCode: gst.hsnCode,
            placeOfSupply: gst.placeOfSupply,
            isReverseCharge: gst.reverseCharge,
            ...parties,
            lutNumber,
            irpStatus: "PENDING",
            autoGenerated: true,
            issuedAt: issueImmediately ? issuedAt : null,
            dueDate,
            billingCycleStart: params.billingCycleStart ?? null,
            billingCycleEnd: params.billingCycleEnd ?? null,
            lineItems: {
              create: lines.map((l) => ({
                position: l.position,
                description: l.description,
                quantity: l.quantity,
                unitPricePaise: l.unitPricePaise,
                taxPaise: l.taxPaise,
                paymentId: l.paymentId,
                hsnCode: gst.hsnCode,
              })),
            },
          },
        });

        // Stamp the accrued payments. The `billableToOrgInvoiceId: null` guard is the
        // secondary defence; #813 Serializable above is what stops two runs both
        // issuing — a concurrent run a no-op for already-claimed payments.
        await tx.payment.updateMany({
          where: {
            id: { in: accrued.map((p) => p.id) },
            billableToOrgInvoiceId: null,
          },
          data: { billableToOrgInvoiceId: invoice.id },
        });

        // #771 / #715 — mark CHARGE_ORG overage events for these bookings settled so
        // the next run can't re-bill them. Their marginal is already in the line
        // amounts via the OVERAGE_INVOICE_ACCRUAL legs summed above.
        //
        // #768 #14/#15 — also stamp invoiceLineItemId so each event points at the
        // exact InvoiceLineItem it rolled into (auditability + reversal). updateMany
        // can't set per-row distinct values, so we map paymentId → lineItemId from
        // the line items we just created (one line per payment) and update per event.
        const createdLineItems = await tx.invoiceLineItem.findMany({
          where: { invoiceId: invoice.id, paymentId: { not: null } },
          select: { id: true, paymentId: true },
        });
        const lineItemByPaymentId = new Map(
          createdLineItems.map((li) => [li.paymentId!, li.id]),
        );

        const overageEvents = await tx.overageEvent.findMany({
          where: {
            overageBehavior: "CHARGE_ORG",
            // #1744 row 6 — only PENDING events can move to ACCRUED; a
            // REVERSED/FAILED one is not an orphan, it is already settled.
            chargeStatus: "PENDING",
            settledAt: null,
            OR: [
              {
                bookingUtilization: {
                  paymentId: { in: accrued.map((p) => p.id) },
                },
              },
              { paymentId: { in: accrued.map((p) => p.id) } },
            ],
          },
          select: {
            id: true,
            paymentId: true,
            bookingUtilization: { select: { paymentId: true } },
          },
        });

        const settledAt = new Date();
        for (const ev of overageEvents) {
          const linePaymentId = ev.paymentId ?? ev.bookingUtilization.paymentId;
          // #775 — PENDING → ACCRUED: now on an issued invoice. The invoice-paid
          // ledger handler flips ACCRUED → CHARGED on payment.
          const moved = await transitionOverage(tx, { id: ev.id }, "ACCRUED", {
            settledAt,
            invoiceLineItemId: lineItemByPaymentId.get(linePaymentId) ?? null,
          });

          // #1357 7.4 (inverse) — the allowed-from guard IS the filter, so an
          // event that is no longer PENDING silently does not move and the
          // discarded count was the only evidence. The payment carries
          // billableToOrgInvoiceId from the stamp above and the next rollup reads
          // only unstamped payments, so nothing gets re-billed; what is lost is
          // the event's own settlement — it never links to the line item that
          // billed it and never reaches CHARGED when the invoice is paid. The
          // invoice still commits — the money is on it and refusing to issue would
          // strand the whole cycle — but the orphan is recorded for a human.
          if (moved === 0) {
            orphanedOverages.push({
              overageEventId: ev.id,
              invoiceId: invoice.id,
              invoiceNumber,
              paymentId: linePaymentId,
            });
          }
        }

        // #1744 row 2 — an ISSUED rollup invoice tells the owners and the
        // integrators, like the subscription cron does. Both are staged on
        // this tx (#1669 outbox): a rollback takes them too, and one row per
        // invoice is guaranteed by the billableToOrgInvoiceId stamp above.
        let notifyStaged: StagedTrigger[] = [];
        let emailArgs: OrgBillingEmailArgs | null = null;
        let credit: InvoiceCreditTaken | null = null;
        if (issueImmediately) {
          credit = await completeInvoiceIssue(tx, organizationId, {
            invoiceId: invoice.id,
            invoiceNumber,
            totalPaise: gst.totalPaise,
            dueDate,
            purchaseOrderId,
            contractId: null,
          });
          const origin = getAppUrl();
          const dashboardUrl = `${origin}/dashboard/organization/${organizationId}/billing/invoices/${invoice.id}`;
          const ownerRows = tx.orgMembership?.findMany
            ? await tx.orgMembership.findMany({
                where: {
                  organizationId,
                  status: "ACTIVE",
                  role: "OWNER",
                },
                select: { userId: true },
              })
            : [];
          notifyStaged =
            (await notifyOrgInvoiceIssued(
              organizationId,
              {
                invoiceNumber,
                orgName: org.name,
                totalPaise: gst.totalPaise,
                creditPaise: credit.creditPaise,
                toPayPaise: credit.toPayPaise,
                currency: "INR",
                dueDate: dueDate.toISOString(),
                dashboardUrl,
                pdfUrl: `${origin}/api/organizations/${organizationId}/billing-account/invoices/${invoice.id}/pdf`,
              },
              { tx, entityRef: `orgInvoice:${invoice.id}` },
            )) ?? [];
          emailArgs = {
            recipientUserIds: ownerRows.map((r) => r.userId),
            organizationId,
            orgName: org.name,
            kind: "INVOICE_ISSUED",
            amountPaise: gst.totalPaise,
            creditTaken: credit.taken,
            owedPaise: credit.toPayPaise,
            currency: "INR",
            invoiceId: invoice.id,
            invoiceNumber,
            dueDate,
            dashboardUrl,
          };
        }

        return {
          result: {
            invoiceId: invoice.id,
            invoiceNumber,
            billedPaymentCount: accrued.length,
            subtotalPaise: gst.subtotalPaise,
            totalPaise: gst.totalPaise,
            heldForPo,
            heldForAddress,
            heldForLut,
          },
          notifyStaged,
          emailArgs,
          settled: credit?.settled ?? null,
        };
      },
      { isolationLevel: "Serializable", maxWait: 10_000, timeout: 15_000 },
    ),
  );
  const { result, notifyStaged, emailArgs, settled } = outcome;

  const stagedBells = notifyStaged ?? [];

  // #1744 row 2 — the post-commit attempt; `attemptTrigger` never throws, the
  // guard only protects the loop so a bell failure cannot hide a committed invoice.
  try {
    for (const row of stagedBells) await attemptTrigger(row);
    if (emailArgs) {
      const stagedEmails = await stageOrgBillingEmail(prisma, emailArgs);
      if (stagedEmails.length > 0) {
        await attemptStaged(
          stagedEmails,
          MONEY_EMAIL_TYPES.ORG_BILLING_RECEIPT,
          EMAIL_BUDGET_MS.JOB,
        );
      }
    }
    if (settled) {
      await attemptSettledInvoiceNotices(settled, EMAIL_BUDGET_MS.JOB);
    }
  } catch (e) {
    reportSentryError(e, { subsystem: "payments" });
    console.error("[invoice-rollup] invoice-issued notify attempt failed:", e);
  }

  // Awaited, not voided: the caller is a cron that disconnects Prisma as soon
  // as it returns, and these rows are the only record that an event was left
  // behind. `recordSystemError` is best-effort internally, so allSettled here
  // is belt-and-braces — one failed insert must not lose the others or throw
  // away an invoice that has already committed.
  if (orphanedOverages.length > 0) {
    const written = await Promise.allSettled(
      orphanedOverages.map((o) =>
        recordSystemError({
          organizationId,
          category: "OVERAGE",
          summary: `OverageEvent ${o.overageEventId} did not move to ACCRUED while rolling up invoice ${o.invoiceNumber} — its marginal is billed on that invoice but the event keeps its previous chargeStatus, so it never links to the line item and never reaches CHARGED when the invoice is paid`,
          err: new Error("OVERAGE_ACCRUAL_TRANSITION_NOOP"),
          context: o,
        }),
      ),
    );
    for (const w of written) {
      if (w.status === "rejected") {
        console.error(
          "[invoice-rollup] orphaned-overage SystemEvent write failed:",
          w.reason,
        );
      }
    }
  }

  return result;
}
