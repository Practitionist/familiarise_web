import type { ExpertNeedsYou } from "@/lib/data/expert-needs-you";
import type { ActivationStep } from "@/lib/enterprise/org-activation";
import type { TAppointment } from "@/types/appointment";

/**
 * Types for the expert dashboard API response
 * Matches the API in /api/dashboard/expert/[expertId]/route.ts
 *
 * Naming convention: T prefix for types (e.g., TExpertOrgSession)
 */

export interface TExpertClientBooking {
  occurrenceId: string;
  appointmentId: string;
  startsAt: Date | string;
  endsAt: Date | string | null;
  expertName: string;
  /** The session on the expert's learner dashboard; null without a learner profile. */
  href: string | null;
}

export interface TExpertOrgSession {
  occurrenceId: string;
  appointmentId: string;
  organizationId: string;
  organizationName: string;
  startsAt: Date | string;
  endsAt: Date | string | null;
  isTentative: boolean;
  completionStatus: string | null;
  meeting: {
    id: string;
    endedAt: Date | string | null;
    endedReason: string | null;
  } | null;
}

/** The published score Home's This month card shows; NULL below the reviewer gate. */
export interface TPerformanceSnapshot {
  publishedRating: number | null;
  ratedReviewerCount: number;
}

/** Home shows the Earnings page's "Available" tile: READY + BATCHED, net of refunds, in paise. */
export interface TFinancialSummary {
  availableEarnings: number;
}

/** Exactly what the expert Home renders; nothing else is read. */
export interface TExpertDashboardResponse {
  appointments: TAppointment[];
  /** Next org-hosted sessions to deliver, metadata only. */
  orgSessions: TExpertOrgSession[];
  /** Next sessions this expert booked as a client; read-only busy time. */
  clientBookings?: TExpertClientBooking[];
  /** Share of requests answered within a day over the last 30 days. */
  responseRate: {
    withinTarget: number;
    total: number;
    withinTargetPct: number | null;
  };
  performanceSnapshot: TPerformanceSnapshot;
  financialSummary: TFinancialSummary;
  /** Earnings exist and the payout account is what stops them. */
  payoutSetup?: { needed: boolean; href: string; livePayoutsEnabled: boolean };
  /** Home's Needs you strip, the requests count included; absent when its read failed. */
  needsYou?: ExpertNeedsYou;
  /** Home's This month card and milestone line. */
  sessionsDelivered?: { thisMonth: number; lifetime: number };
  /** Home's setup checklist; absent once every step is done. */
  firstRun?: { steps: ActivationStep[] };
}
