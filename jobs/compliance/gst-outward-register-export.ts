/**
 * Outward-supplies register export (#1370) — the monthly GSTR-1 working file.
 *
 * Runs in hourly slices on the 2nd of each month for the previous IST calendar
 * month, ahead of the 11th filing deadline. Three things happen, in order:
 *
 *   1. A healer mints the consumer tax invoice for up to `limit` SUCCEEDED
 *      payments in the period that never got one, because a mint is
 *      deliberately allowed to fail silently at checkout rather than roll back
 *      a confirmed booking.
 *   2. Every invoice and credit note issued in the period, B2B and B2C, is
 *      read and shaped into one register, and the CSV is uploaded to the
 *      private finance bucket at a path fixed by the period, so a re-run
 *      overwrites it.
 *   3. Only after that upload succeeds, the documents the file carries (by
 *      id) are stamped with `gstr1ExportedAt` so a re-run does not re-stamp
 *      them. The CSV is always a full-period snapshot, so the stamp is a
 *      reporting marker, never a filter on what gets exported.
 *
 * The output carries no PAN, no bank detail and no buyer address — only what
 * a GSTR-1 line needs.
 */

import prisma from "@/lib/prisma";
import * as Sentry from "@sentry/nextjs";
import {
  GST_UNREGISTERED_SKIP,
  reportConfigSkip,
  type ConfigSkip,
} from "@/lib/cron/config-skip";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import {
  buildOutwardRegister,
  buildOutwardRegisterCsv,
  gstOutwardRegisterCsvStoragePath,
  type OutwardRegisterRow,
} from "@/lib/compliance/gst-outward-register";
import {
  CONSUMER_INVOICEABLE_PAYMENT_WHERE,
  mintConsumerInvoice,
} from "@/lib/payments/billing/consumer-invoice";
import {
  assertSalesCanBeJudged,
  dated,
  saleKind,
  taxablePaymentWhere,
} from "@/lib/payments/go-live";
import {
  hasTestNumber,
  isTestOrgInvoice,
} from "@/lib/payments/billing/test-documents";
import {
  SUPPLY_DATE_SELECT,
  supplyDate,
} from "@/lib/payments/billing/supply-date";
import { uploadPrivateFinanceObject } from "@/lib/storage/private-finance-object";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import { platformSupplierForJob } from "@/lib/pdf/supplier";
import {
  previousIstCalendarMonthStart,
  nextMonthStart,
  istMonthStart,
} from "@/lib/compliance/ist-period";

/** Statuses that mean the org invoice was never actually issued to a buyer, so
 *  it is not an outward supply for the period. */
const UNISSUED_ORG_INVOICE_STATUSES = ["DRAFT", "VOID", "CANCELLED"] as const;

/** The requested `YYYY-MM` month, else the previous calendar month in IST. */
function resolvePeriod(period?: string): {
  periodStart: Date;
  periodEnd: Date;
} {
  const periodStart = period
    ? istMonthStart(period)
    : previousIstCalendarMonthStart();
  return { periodStart, periodEnd: nextMonthStart(periodStart) };
}

/**
 * The period's SUCCEEDED, real consumer payments that have no tax invoice, oldest first, by {@link supplyDate}. Only an
 * order that crosses a period edge before its capture was recorded needs the gateway's own time.
 */
async function withoutInvoiceIn(
  periodStart: Date,
  periodEnd: Date,
): Promise<string[]> {
  const payments = await prisma.payment.findMany({
    where: {
      ...CONSUMER_INVOICEABLE_PAYMENT_WHERE,
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
      consumerInvoice: null,
      createdAt: { lt: periodEnd },
      AND: [dated({ gte: periodStart }), taxablePaymentWhere()],
    },
    select: { id: true, ...SUPPLY_DATE_SELECT },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const inPeriod: string[] = [];
  for (const payment of payments) {
    const recordedAt = payment.capturedAt ?? payment.createdAt;
    const suppliedAt =
      payment.createdAt >= periodStart && recordedAt < periodEnd
        ? recordedAt
        : await supplyDate(prisma, payment);
    if (suppliedAt >= periodStart && suppliedAt < periodEnd) {
      inPeriod.push(payment.id);
    }
  }
  return inPeriod;
}

/**
 * Mint the consumer invoice for up to `limit` SUCCEEDED, non-deleted payments
 * in the period that still have none, oldest first. A minted payment leaves the
 * cohort, so successive slices drain it. Each mint runs in its own short
 * transaction so one unmintable payment cannot abort the rest of the sweep.
 */
async function ensureConsumerInvoicesForPeriod(
  periodStart: Date,
  periodEnd: Date,
  limit: number,
  signal: AbortSignal,
): Promise<{ minted: number; skipped: number }> {
  const candidates = await withoutInvoiceIn(periodStart, periodEnd);

  let minted = 0;
  let skipped = 0;
  for (const paymentId of candidates.slice(0, limit)) {
    if (signal.aborted) break;
    try {
      const result = await prisma.$transaction((tx) =>
        mintConsumerInvoice(tx, { paymentId }),
      );
      if (result.consumerInvoiceId) minted += 1;
      else skipped += 1;
    } catch (error) {
      // Another minter won this payment; its number rolled back with the loser.
      if (!isUniqueViolationOn(error, "paymentId")) throw error;
    }
  }
  return { minted, skipped };
}

/** The ids of every document a register file carries, by table: the stamp writes exactly these. */
type ReportedIds = {
  consumerInvoices: string[];
  orgInvoices: string[];
  consumerCreditNotes: string[];
  orgCreditNotes: string[];
};

/** What dates a sale for `saleKind`. */
const SALE_DATE = { capturedAt: true, createdAt: true } as const;

async function collectRows(
  periodStart: Date,
  periodEnd: Date,
): Promise<{
  rows: OutwardRegisterRow[];
  ids: ReportedIds;
  /** Numbers of a real series that test sales took; left out of the file and named for the accountant. */
  practiceDocuments: string[];
}> {
  const [issued, orgIssued, consumerNotes, orgNotes] = await Promise.all([
    prisma.consumerInvoice.findMany({
      where: { issuedAt: { gte: periodStart, lt: periodEnd } },
      select: {
        id: true,
        invoiceNumber: true,
        issuedAt: true,
        suppliedAt: true,
        placeOfSupply: true,
        taxableValuePaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        totalPaise: true,
        sacCode: true,
        paymentId: true,
        needsBuyerAddress: true,
        payment: { select: SALE_DATE },
      },
      orderBy: { issuedAt: "asc" },
    }),
    prisma.organizationInvoice.findMany({
      where: {
        issuedAt: { gte: periodStart, lt: periodEnd },
        status: { notIn: [...UNISSUED_ORG_INVOICE_STATUSES] },
      },
      select: {
        id: true,
        invoiceNumber: true,
        issuedAt: true,
        placeOfSupply: true,
        buyerGstin: true,
        subtotalPaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        totalPaise: true,
        hsnCode: true,
        paymentId: true,
      },
      orderBy: { issuedAt: "asc" },
    }),
    prisma.consumerCreditNote.findMany({
      where: {
        issuedAt: { gte: periodStart, lt: periodEnd },
        isCommercial: false,
      },
      select: {
        id: true,
        creditNoteNumber: true,
        issuedAt: true,
        taxableValuePaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        totalPaise: true,
        consumerInvoice: {
          select: {
            invoiceNumber: true,
            suppliedAt: true,
            placeOfSupply: true,
            sacCode: true,
            paymentId: true,
            needsBuyerAddress: true,
            payment: { select: SALE_DATE },
          },
        },
      },
      orderBy: { issuedAt: "asc" },
    }),
    prisma.creditNote.findMany({
      where: {
        status: "ISSUED",
        issuedAt: { gte: periodStart, lt: periodEnd },
        isCommercial: false,
      },
      select: {
        id: true,
        creditNoteNumber: true,
        issuedAt: true,
        subtotalPaise: true,
        cgstPaise: true,
        sgstPaise: true,
        igstPaise: true,
        totalPaise: true,
        invoice: {
          select: {
            invoiceNumber: true,
            issuedAt: true,
            placeOfSupply: true,
            buyerGstin: true,
            hsnCode: true,
            paymentId: true,
          },
        },
      },
      orderBy: { issuedAt: "asc" },
    }),
  ]);

  const testNumbers: string[] = [];
  const real = <T>(
    docs: T[],
    numberOf: (doc: T) => string,
    isTest: (doc: T) => boolean,
  ) =>
    docs.filter((doc) => {
      if (!isTest(doc)) return true;
      if (!hasTestNumber(numberOf(doc))) testNumbers.push(numberOf(doc));
      return false;
    });
  const consumerInvoices = real(
    issued,
    (inv) => inv.invoiceNumber,
    (inv) => saleKind(inv.payment) !== "REAL",
  );
  const orgInvoices = real(
    orgIssued,
    (inv) => inv.invoiceNumber,
    isTestOrgInvoice,
  );
  const consumerCreditNotes = real(
    consumerNotes,
    (note) => note.creditNoteNumber,
    (note) => saleKind(note.consumerInvoice.payment) !== "REAL",
  );
  const orgCreditNotes = real(
    orgNotes,
    (note) => note.creditNoteNumber,
    (note) =>
      hasTestNumber(note.creditNoteNumber) ||
      isTestOrgInvoice(
        note.invoice ?? {
          invoiceNumber: note.creditNoteNumber,
          issuedAt: note.issuedAt,
        },
      ),
  );

  const rows: OutwardRegisterRow[] = [];

  for (const inv of consumerInvoices) {
    rows.push({
      docType: "INVOICE",
      docNumber: inv.invoiceNumber,
      docDate: inv.issuedAt,
      supplyDate: inv.suppliedAt,
      buyerType: "B2C",
      buyerGstin: null,
      placeOfSupply: inv.placeOfSupply,
      taxablePaise: inv.taxableValuePaise,
      cgstPaise: inv.cgstPaise,
      sgstPaise: inv.sgstPaise,
      igstPaise: inv.igstPaise,
      totalPaise: inv.totalPaise,
      sacCode: inv.sacCode,
      originalInvoiceNumber: null,
      paymentId: inv.paymentId,
      needsBuyerAddress: inv.needsBuyerAddress,
    });
  }

  for (const inv of orgInvoices) {
    rows.push({
      docType: "INVOICE",
      docNumber: inv.invoiceNumber,
      // An issued invoice always carries `issuedAt`; the column is nullable
      // only because DRAFT rows exist, and those are filtered out above.
      docDate: inv.issuedAt ?? new Date(0),
      supplyDate: inv.issuedAt,
      buyerType: "B2B",
      buyerGstin: inv.buyerGstin,
      placeOfSupply: inv.placeOfSupply,
      taxablePaise: inv.subtotalPaise,
      cgstPaise: inv.cgstPaise,
      sgstPaise: inv.sgstPaise,
      igstPaise: inv.igstPaise,
      totalPaise: inv.totalPaise,
      sacCode: inv.hsnCode,
      originalInvoiceNumber: null,
      paymentId: inv.paymentId,
      needsBuyerAddress: false,
    });
  }

  for (const note of consumerCreditNotes) {
    rows.push({
      docType: "CREDIT_NOTE",
      docNumber: note.creditNoteNumber,
      docDate: note.issuedAt,
      supplyDate: note.consumerInvoice.suppliedAt,
      buyerType: "B2C",
      buyerGstin: null,
      placeOfSupply: note.consumerInvoice.placeOfSupply,
      taxablePaise: note.taxableValuePaise,
      cgstPaise: note.cgstPaise,
      sgstPaise: note.sgstPaise,
      igstPaise: note.igstPaise,
      totalPaise: note.totalPaise,
      sacCode: note.consumerInvoice.sacCode,
      originalInvoiceNumber: note.consumerInvoice.invoiceNumber,
      paymentId: note.consumerInvoice.paymentId,
      needsBuyerAddress: note.consumerInvoice.needsBuyerAddress,
    });
  }

  for (const note of orgCreditNotes) {
    rows.push({
      docType: "CREDIT_NOTE",
      docNumber: note.creditNoteNumber,
      docDate: note.issuedAt ?? new Date(0),
      supplyDate: note.invoice?.issuedAt ?? null,
      buyerType: "B2B",
      buyerGstin: note.invoice?.buyerGstin ?? null,
      placeOfSupply: note.invoice?.placeOfSupply ?? null,
      taxablePaise: note.subtotalPaise,
      cgstPaise: note.cgstPaise,
      sgstPaise: note.sgstPaise,
      igstPaise: note.igstPaise,
      totalPaise: note.totalPaise,
      sacCode: note.invoice?.hsnCode ?? "999293",
      originalInvoiceNumber: note.invoice?.invoiceNumber ?? null,
      paymentId: note.invoice?.paymentId ?? null,
      needsBuyerAddress: false,
    });
  }

  const idsOf = (docs: { id: string }[]) => docs.map((d) => d.id);
  return {
    rows,
    ids: {
      consumerInvoices: idsOf(consumerInvoices),
      orgInvoices: idsOf(orgInvoices),
      consumerCreditNotes: idsOf(consumerCreditNotes),
      orgCreditNotes: idsOf(orgCreditNotes),
    },
    practiceDocuments: testNumbers,
  };
}

export interface GstOutwardRegisterExportResult {
  success: boolean;
  period: string;
  storagePath: string;
  mintedByHealer: number;
  skippedByHealer: number;
  /** Payments of the period still without an invoice; once minted, each is on its issue month's register. */
  withoutInvoice: number;
  documentCount: number;
  /** Numbers of a real series that test sales took before the switch: not in the file, for the accountant to settle. */
  practiceDocuments: string[];
  warnings: number;
  skipped?: ConfigSkip;
}

/**
 * The locked export, driven by the `/api/cleanup/gst-outward-register-export`
 * twin; `cleanupRoute` applies the maintenance guard.
 *
 * @param opts.limit Payments the invoice healer may mint in this run.
 * @param opts.period Optional `YYYY-MM` IST month; defaults to the previous one.
 */
export async function runGstOutwardRegisterExport(opts: {
  limit: number;
  period?: string;
}): Promise<GstOutwardRegisterExportResult> {
  // Without a supplier no consumer invoice can be minted, so a register would
  // understate B2C supplies: an unset GSTIN skips, an unusable one throws.
  if (!platformSupplierForJob()) {
    const skipped = GST_UNREGISTERED_SKIP;
    reportConfigSkip("gst-outward-register-export", skipped);
    return {
      success: true,
      period: "",
      storagePath: "",
      mintedByHealer: 0,
      skippedByHealer: 0,
      withoutInvoice: 0,
      documentCount: 0,
      practiceDocuments: [],
      warnings: 0,
      skipped,
    };
  }
  assertSalesCanBeJudged();
  // Fail-CLOSED, unlike the read-only compliance drafts. The healer inside
  // allocates numbers from a gapless statutory series, and two concurrent
  // runs would both probe a payment as un-invoiced, both take a number, and
  // one would lose the unique — leaving a permanent gap in the series. Not
  // producing the register is recoverable; a gap is not.
  return await withCronLock(
    "gst-outward-register-export",
    { failMode: "closed" },
    async ({ signal }) => {
      const { periodStart, periodEnd } = resolvePeriod(opts.period);

      const healed = await ensureConsumerInvoicesForPeriod(
        periodStart,
        periodEnd,
        opts.limit,
        signal,
      );
      // The run that took the lease over uploads and stamps the register.
      signal.throwIfAborted();
      if (healed.minted > 0) {
        console.warn(
          `[gst-register] WARN minted ${healed.minted} consumer invoice(s) that checkout did not — ` +
            `investigate the mint path if this count stays non-zero.`,
        );
        Sentry.logger.warn("job:gst-register-healed-invoices", {
          minted: healed.minted,
        });
      }

      const { length: withoutInvoice } = await withoutInvoiceIn(
        periodStart,
        periodEnd,
      );

      const { rows, ids, practiceDocuments } = await collectRows(
        periodStart,
        periodEnd,
      );
      if (practiceDocuments.length > 0) {
        console.warn(
          `[gst-register] WARN ${practiceDocuments.length} document(s) of test sales took a real number and are not in this file; give them to the accountant: ${practiceDocuments.join(", ")}`,
        );
      }
      const register = buildOutwardRegister(rows, periodStart, periodEnd);

      // Commercial notes reverse no tax, so they are not GSTR-1 documents.
      const periodIssued = { gte: periodStart, lt: periodEnd };
      const commercialNotes =
        (await prisma.consumerCreditNote.count({
          where: { issuedAt: periodIssued, isCommercial: true },
        })) +
        (await prisma.creditNote.count({
          where: {
            status: "ISSUED",
            issuedAt: periodIssued,
            isCommercial: true,
          },
        }));
      if (commercialNotes > 0) {
        console.warn(
          `[gst-register] WARN ${commercialNotes} commercial credit note(s), which reverse no tax, were left out of the register`,
        );
      }

      const storagePath = gstOutwardRegisterCsvStoragePath(
        periodStart,
        periodEnd,
      );
      signal.throwIfAborted();
      await uploadPrivateFinanceObject({
        storagePath,
        body: Buffer.from(buildOutwardRegisterCsv(register.rows), "utf8"),
        contentType: "text/csv; charset=utf-8",
      });

      for (const warning of register.warnings) {
        console.warn(`[gst-register] WARN ${warning}`);
      }
      if (register.warnings.length > 0) {
        Sentry.logger.warn("job:gst-register-warnings", {
          period: register.periodLabel,
          count: register.warnings.length,
        });
      }

      // Stamp exactly the documents the uploaded file carries, in one
      // transaction and only while unstamped: one issued after the read waits
      // for the next file, and a re-run never moves a first-reported time.
      const stampedAt = new Date();
      const unstamped = (docIds: string[]) => ({
        id: { in: docIds },
        gstr1ExportedAt: null,
      });
      const stamp = { gstr1ExportedAt: stampedAt };
      await prisma.$transaction([
        prisma.consumerInvoice.updateMany({
          where: unstamped(ids.consumerInvoices),
          data: stamp,
        }),
        prisma.organizationInvoice.updateMany({
          where: unstamped(ids.orgInvoices),
          data: stamp,
        }),
        prisma.consumerCreditNote.updateMany({
          where: unstamped(ids.consumerCreditNotes),
          data: stamp,
        }),
        prisma.creditNote.updateMany({
          where: unstamped(ids.orgCreditNotes),
          data: stamp,
        }),
      ]);

      // One summary line, no PII: counts and totals only.
      console.log(
        JSON.stringify({
          event: "gst_outward_register_exported",
          period: register.periodLabel,
          storagePath,
          mintedByHealer: healed.minted,
          skippedByHealer: healed.skipped,
          withoutInvoice,
          ...register.totals,
          commercialNotesExcluded: commercialNotes,
          practiceDocuments: practiceDocuments.length,
          warnings: register.warnings.length,
        }),
      );

      return {
        success: true,
        period: register.periodLabel,
        storagePath,
        mintedByHealer: healed.minted,
        skippedByHealer: healed.skipped,
        withoutInvoice,
        documentCount: register.totals.documentCount,
        practiceDocuments,
        warnings: register.warnings.length,
      };
    },
  );
}
