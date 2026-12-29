/**
 * Shared types for Dispute API responses.
 * Used by admin/disputes, staff/disputes and their detail pages.
 */

import type { DisputeStatus } from "@prisma/client";

import type { DisputeReceipt } from "@/lib/backoffice/money-list-schemas";
import type { BookingRef } from "@/lib/data/booking-title";

/**
 * Represents a JSON value from Prisma's Json type.
 * Used for fields like `evidence` and `metadata` that store arbitrary JSON.
 */
type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface DisputeDetails {
  id: string;
  disputeId: string;
  /** Paise. Was declared as `amount`, which the API never returned. */
  amountPaise: number;
  currency: string;
  status: DisputeStatus;
  reason: string | null;
  paymentGateway: string;
  /** Null when the dispute is about an organisation's money or a payment we hold. */
  paymentId: string | null;
  dueAt: string | null;
  isChargeRefundable: boolean;
  /** Present only for viewers holding `disputes.manage`. */
  evidence?: JsonValue | null;
  evidenceSubmittedAt: string | null;
  assignedToUserId: string | null;
  assignedTo: { id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
  /** What the bank took; null while the dispute is open or the figure is missing. */
  deductedAmountPaise: number | null;
  /** Wallet money no booking may spend until we know what the bank took. */
  walletHeldPaise: number;
  /** What the organisation still owes after a lost top-up. */
  walletOwedPaise: number;
  /** Fees the bank charged past the first round. */
  fees: Array<{
    id: string;
    phase: "PRE_ARBITRATION" | "ARBITRATION";
    amountPaise: number;
    reversedAt: string | null;
    /** The expert or the organisation that pays it; null when we do. */
    paidBy: string | null;
    paidByOrganisation: boolean;
  }>;
  receipt: DisputeReceipt | null;
  payment: {
    id: string;
    paymentIntent: string;
    paymentStatus: string;
    amountPaise: number;
    currency: string;
    paymentMethod: string | null;
    createdAt: string;
    user: {
      id: string;
      name: string | null;
      /** Present only for viewers holding `disputes.manage`. */
      email?: string;
    };
    /** The booking's plan title, beside its id and kind. */
    booking: BookingRef | null;
  } | null;
  evidencePack?: DisputeEvidencePack;
}

export interface DisputeEvidencePack {
  booking: {
    appointmentId: string;
    appointmentType: string;
    createdAt: string;
  } | null;
  occurrences: {
    total: number;
    completedCount: number;
    outcomes: Array<{
      id: string;
      startsAt: string;
      endsAt: string;
      completionStatus: string;
      outcome: string | null;
    }>;
  };
  attendance: {
    presentCount: number;
    recordsFound: boolean;
    /** Sessions whose Stream attendance record is not stored yet. */
    pendingSessions: number;
    summary: string;
  };
  supportHistory: {
    ticketCount: number;
    openCount: number;
    threads: Array<{
      id: string;
      status: string;
      category: string;
      referenceNumber: string | null;
      ticketStatus: string | null;
      priority: string | null;
      createdAt: string;
    }>;
  };
}
