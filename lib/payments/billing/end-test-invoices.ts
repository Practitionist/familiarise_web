/** Unpaid test invoices of sponsors and hybrids end at the go-live moment; the daily dunning run does it. */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { recordSystemEventSafe } from "@/lib/enterprise/system-events";
import { attemptSettledInvoiceNotices } from "@/lib/payments/billing/org-invoice-settlement";
import { voidOrgInvoice } from "@/lib/payments/billing/org-invoice-void";
import { endedTestInvoiceWhere } from "@/lib/payments/billing/test-documents";
import prisma from "@/lib/prisma";

/** One finding per invoice the void refuses; the run never takes that invoice up again. */
const LEFT_PREFIX = "test-invoice-left:";
/** Money or credit of the organisation is on it, so a person decides. */
const LEFT_TO_STAFF: ReadonlySet<string> = new Set([
  "INVOICE_PART_PAID_USE_REFUND",
  "INVOICE_CREDIT_USED_ELSEWHERE",
]);

/** Voids up to `limit` of them, through the platform's own void; answers how many it took up and how many failed. */
export async function endTestInvoices(opts: {
  limit: number;
  now: Date;
  signal: AbortSignal;
}): Promise<{ taken: number; voided: number; failed: number }> {
  const result = { taken: 0, voided: 0, failed: 0 };
  const ended = endedTestInvoiceWhere(opts.now);
  if (!ended || opts.limit <= 0) return result;
  const left = await prisma.systemEvent.findMany({
    where: { correlationId: { startsWith: LEFT_PREFIX } },
    select: { correlationId: true },
  });
  const invoices = await prisma.organizationInvoice.findMany({
    where: {
      AND: [ended],
      status: { in: ["ISSUED", "OVERDUE"] },
      id: {
        notIn: left.flatMap(({ correlationId }) =>
          correlationId ? [correlationId.slice(LEFT_PREFIX.length)] : [],
        ),
      },
    },
    orderBy: { id: "asc" },
    take: opts.limit,
    select: { id: true, organizationId: true, invoiceNumber: true },
  });
  for (const { id: invoiceId, organizationId, invoiceNumber } of invoices) {
    if (opts.signal.aborted) break;
    result.taken += 1;
    try {
      const { settled } = await withSerializableRetry(() =>
        prisma.$transaction(
          (tx) =>
            voidOrgInvoice(tx, {
              organizationId,
              invoiceId,
              mode: "FORGIVE",
              reason: "test invoice from before we took real payments",
              actorOrgMembershipId: null,
            }),
          {
            isolationLevel: "Serializable",
            maxWait: 10_000,
            timeout: 15_000,
          },
        ),
      );
      result.voided += 1;
      for (const invoice of settled) {
        await attemptSettledInvoiceNotices(invoice);
      }
    } catch (error) {
      if (!(error instanceof OpsRefusal && LEFT_TO_STAFF.has(error.code))) {
        result.failed += 1;
        console.error(`[dunning] test invoice ${invoiceId} not voided:`, error);
        continue;
      }
      await recordSystemEventSafe({
        db: prisma,
        organizationId,
        category: "INVOICE",
        severity: "ERROR",
        message: `TEST_INVOICE_LEFT: test invoice ${invoiceNumber} from before the go-live moment holds money or credit, so it was not voided: ${error.message} No reminder goes out for it.`,
        correlationId: `${LEFT_PREFIX}${invoiceId}`,
        context: { invoiceId, code: error.code },
      });
    }
  }
  return result;
}
