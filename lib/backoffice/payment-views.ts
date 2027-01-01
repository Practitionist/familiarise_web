/**
 * The log of who of our staff opened one person's money records, whose, when and for which support case: what a customer
 * paid, and what an expert earned. It is kept for one year (DPDP Rules 2025, Rule 6) and never holds an amount, a card or
 * a payment number.
 */
import { scheduleAfter } from "@/lib/api/after-safe";
import {
  VIEW_CASE_HEADER,
  VIEW_ID_HEADER,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
import { newId } from "@/lib/ids/new-id";
import { reportSentryError } from "@/lib/observability/report";
import prisma from "@/lib/prisma";
import { searchId } from "@/schemas/common/id";

/** The screens that show one person's payments, then those that show one expert's earnings or payouts. */
export const PAYMENT_VIEW_SCREENS = [
  "person",
  "search",
  "payment",
  "trace",
  "case",
  "dispute",
  "expert",
  "earnings",
  "payouts",
  "payout",
] as const;
export type PaymentViewScreen = (typeof PAYMENT_VIEW_SCREENS)[number];

export interface PaymentView extends PaymentViewRequest {
  actorUserId: string;
  screen: PaymentViewScreen;
  /** Whose records were shown; nobody when none were. */
  customerUserIds: readonly string[];
}

/** What a read says of its screen. Without a readable id it counts as an open of its own, so nothing goes unlogged. */
export const paymentViewOf = (headers: Headers): PaymentViewRequest => ({
  viewId: searchId(headers.get(VIEW_ID_HEADER) ?? "") ?? newId(),
  caseId: searchId(headers.get(VIEW_CASE_HEADER) ?? ""),
});

/** True until a write works again, so an outage is reported once and not once for every page opened in it. */
let failureReported = false;

/**
 * Logs one open, after the answer is sent: a failed write never holds the page back from staff. A refetch by the same
 * open screen finds its row of that day and writes nothing. The day is the server's own, so an id sent again by hand
 * hides no later day.
 */
export function logPaymentView(view: PaymentView): void {
  const { viewId, caseId, actorUserId, screen } = view;
  const customers = [...new Set(view.customerUserIds)];
  if (customers.length === 0) return;
  void scheduleAfter(async () => {
    try {
      await prisma.paymentViewLog.createMany({
        data: customers.map((customerUserId) => ({
          id: newId(),
          viewId,
          actorUserId,
          customerUserId,
          caseId,
          screen,
        })),
        skipDuplicates: true,
      });
      failureReported = false;
    } catch (error) {
      console.error("[payment views] an open was not logged:", error);
      if (failureReported) return;
      failureReported = true;
      reportSentryError(error, { subsystem: "admin", op: "payment-view-log" });
    }
  }, "payment-view-log");
}
