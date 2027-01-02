import { z } from "zod";

import type { RefundDoor } from "@/components/dashboard/backoffice/money/RefundDoorDialog";
import { targetRefSchema } from "@/lib/backoffice/money-list-schemas";

export const REFUND_NEEDS_QUERY_KEY = ["money-refund-needs"] as const;

/** The refunds the automatic paths left for a person, as the needs-action list answers them. */
export const refundNeedsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      message: z.string(),
      createdAt: z.string(),
      paymentId: z.string().nullable(),
      /** A credit seat gets the credit refund; a held paid seat, a stuck owed refund or a held top-up a refund; a support remedy its case. */
      kind: z
        .enum([
          "credit",
          "held-paid-seat",
          "incident-no-show-claim",
          "incident-undated-seat",
          "seat-share-unrecorded",
          "dispute-figure-mismatch",
          "dispute-awaiting-figure",
          "fee-credit",
          "org-credit",
          "stuck-owed-refund",
          "owed-already-held",
          "support-recommendation",
          "slow-refund",
        ])
        .optional(),
      occurrenceId: z.string().nullish(),
      unitPaise: z.number().nullish(),
      /** A held top-up's amount, preset in the refund dialog. */
      amountPaise: z.number().nullish(),
      /** A paid top-up whose own hold may now be released. */
      holdRef: z.string().nullish(),
      releasable: z.boolean().optional(),
      caseId: z.string().nullish(),
      /** Something waiting for a dispute's missing figure: the dispute an operator records it on. */
      disputeRowId: z.string().nullish(),
      /** Money the bank took twice, still owed back by Razorpay: the key an operator closes it by. */
      receivableRef: z.string().nullish(),
      /** A bank fee to send back by hand: to whom, and what we owe them now. */
      feeCredit: z
        .object({
          rail: z.enum(["EXPERT", "ORG"]),
          payeeId: z.string(),
          name: z.string(),
          amountPaise: z.number(),
        })
        .nullish(),
      /** An organisation's credit to send back by hand, less the invoices it still owes. */
      orgCredit: z
        .object({
          organizationId: z.string(),
          name: z.string(),
          amountPaise: z.number(),
        })
        .nullish(),
      /** An owed refund Razorpay has no try left for, which staff may pay to the payer's own account. */
      byBank: z
        .object({
          paymentId: z.string(),
          name: z.string(),
          amountPaise: z.number(),
        })
        .nullish(),
      /** A refund left to a person: the row's own figure, before any refund. */
      sharePaise: z.number().nullish(),
      /** The payment as it stands for such a row, and the most the row's refund may send now. */
      share: z
        .object({
          refundedPaise: z.number(),
          refundedSincePaise: z.number(),
          balancePaise: z.number(),
          capPaise: z.number(),
        })
        .nullish(),
      /** Record refs (plan, refund) kept out of the message. */
      details: z.string().nullish(),
      /** A queued partial credit return: ops may answer that no credit is owed. */
      creditPlan: z.boolean().optional(),
      /** Who paid, and for which booking. */
      target: targetRefSchema.nullable().optional(),
    }),
  ),
});
export type RefundNeed = z.infer<typeof refundNeedsSchema>["items"][number];

export async function fetchRefundNeeds(): Promise<{ items: RefundNeed[] }> {
  const res = await fetch("/api/admin/refunds/needs-human");
  if (!res.ok) throw new Error("Failed to load");
  return refundNeedsSchema.parse(await res.json());
}

/** The refund dialog an action opens, and what it is opened with. */
export interface RefundDialogRequest {
  door: RefundDoor;
  paymentId?: string;
  occurrenceId?: string;
  amountRupees?: string;
  topUpRef?: string;
}

const rupees = (paise: number | null | undefined) =>
  typeof paise === "number" ? (paise / 100).toFixed(2) : undefined;

/** A transfer an admin makes by hand and then records: to whom, how much, and the door that records it. */
export interface TransferToRecord {
  name: string;
  amountPaise: number;
  door: string;
  /** What the door is told beside the transfer. */
  payee: Record<string, string>;
  /** A refund goes only to an account the payer asked for, which the admin confirms. */
  payerAsks?: true;
}

export function transferToRecord(item: RefundNeed): TransferToRecord | null {
  if (item.feeCredit) {
    const { rail, payeeId, name, amountPaise } = item.feeCredit;
    return {
      name,
      amountPaise,
      door: "/api/admin/dispute-fee-credits",
      payee: { rail, payeeId },
    };
  }
  if (item.orgCredit) {
    const { organizationId, name, amountPaise } = item.orgCredit;
    return {
      name,
      amountPaise,
      door: "/api/admin/invoice-credits",
      payee: { organizationId },
    };
  }
  if (item.byBank) {
    const { paymentId, name, amountPaise } = item.byBank;
    return {
      name,
      amountPaise,
      door: "/api/admin/refunds/by-bank",
      payee: { paymentId },
      payerAsks: true,
    };
  }
  return null;
}

/** A held seat opens the refund dialog keyed to its session, at its unit. */
export function refundDialogFor(item: RefundNeed): RefundDialogRequest {
  const paymentId = item.paymentId ?? undefined;
  switch (item.kind) {
    // A hand refund settles a stuck owed marker and unblocks the cancel; a
    // released seat's row whose facts do not parse falls back to the plain door.
    case "stuck-owed-refund":
    case "seat-share-unrecorded":
      return { door: "issue", paymentId };
    // Another refund held this one: refund its amount by hand, then release the hold.
    case "owed-already-held":
      return {
        door: "issue",
        paymentId,
        topUpRef: item.holdRef ?? undefined,
        amountRupees: rupees(item.amountPaise),
      };
    case "held-paid-seat":
      return {
        door: "issue",
        paymentId,
        occurrenceId: item.occurrenceId ?? undefined,
        amountRupees: rupees(item.unitPaise),
      };
    default:
      return { door: "credits", paymentId };
  }
}

/** Kinds a hand refund never answers: a case, a review by hand, or a dispute figure settles them. */
const NO_REFUND_KINDS = new Set<RefundNeed["kind"]>([
  "support-recommendation",
  "incident-no-show-claim",
  "incident-undated-seat",
  "dispute-figure-mismatch",
  "dispute-awaiting-figure",
  "fee-credit",
  "org-credit",
  "slow-refund",
]);

const CASH_REFUND_KINDS = new Set<RefundNeed["kind"]>([
  "held-paid-seat",
  "stuck-owed-refund",
  "owed-already-held",
  "seat-share-unrecorded",
]);

/** A row left to a person is answered from its own actions, not the plain refund door, whose refund records no purpose. */
export const answersUnrecordedShare = (item: RefundNeed): boolean =>
  item.kind === "seat-share-unrecorded" &&
  !!item.paymentId &&
  typeof item.sharePaise === "number";

/** The refund button an item shows, or null when a refund is not what it needs. */
export function refundActionLabel(item: RefundNeed): string | null {
  if (
    !item.paymentId ||
    NO_REFUND_KINDS.has(item.kind) ||
    answersUnrecordedShare(item)
  ) {
    return null;
  }
  // A settled top-up only waits for its hold release.
  if (item.kind === "owed-already-held" && typeof item.amountPaise !== "number")
    return null;
  return CASH_REFUND_KINDS.has(item.kind) ? "Refund it" : "Give sessions back";
}
