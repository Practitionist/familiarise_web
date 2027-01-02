import {
  cleanupRoute,
  parseLimitParam,
  parseDeleteFlag,
  parseGstPeriodParam,
  parseLimitParamOrDefault,
  parseTdsReturnParams,
  parseWindowStartParam,
  statusFor,
  type CleanupRouteHandlers,
} from "@/lib/cron/cleanup-route";
import { parseDateParam, parseResumeParam } from "@/lib/cron/date-param";
import { adminActorId } from "@/lib/cron/run-context";
import { reportConfigSkip, type ConfigSkip } from "@/lib/cron/config-skip";
import type { JobCategory } from "@/lib/cron/job-categories";
import { reminderRunNeedsAttention } from "@/lib/digital-products/review-reminder-result";
import type { FrozenWallet } from "@/lib/payments/wallet-freeze";
import type { Tx } from "@/lib/prisma";
import type {
  Finding,
  ReconcileReport,
} from "@/scripts/reconcile/reconcile-ledgers";

/** What the operations console shows and how its Run door executes each job. */
export interface CleanupJobMeta {
  title: string;
  description: string;
  /** One sentence on what the job does for the business; the console shows it in place of `description`. */
  operatorDescription?: string;
  category: JobCategory;
  /** `after`: answered 202 and run after the response, for runs that outlive the edge timeout. */
  manualRun: "inline" | "after";
}

/**
 * The ticker's idle probe: `hasWork` reuses the job's own claim predicate, and
 * a false answer skips the due tick. It answers true without querying once
 * `outOfTime()`, checked before every statement. `alwaysRun` says why the job has no probe.
 */
export type IdleProbe =
  | {
      hasWork: (
        db: Tx,
        now: Date,
        outOfTime: () => boolean,
      ) => Promise<boolean>;
    }
  | { alwaysRun: string };

export interface CleanupJobEntry {
  meta: CleanupJobMeta;
  build: () => CleanupRouteHandlers;
  idle: IdleProbe;
}

// Per-run defaults for the per-row booking sweeps the ticker drives. `?limit=`
// overrides them (clamped to LIMIT_CAP); no caller gets an unbounded cohort.
/** Sessions per page of a reminder window; each costs a bell and an email, and a window pages until the drain deadline. */
const REMINDER_SESSIONS_PER_PAGE = 25;
/** Parents and slot outcomes per bite; one Stream report each, bites until the drain deadline. */
const MAX_AUTO_COMPLETE_PER_PASS = 25;
/** Candidates per bite; each is checked against a Stream call report. */
const MAX_NO_SHOW_CANDIDATES = 10;
/** Rows per stale-request arm; the refund arm calls the gateway per row. */
const MAX_STALE_REQUESTS_PER_ARM = 20;
/** Slot rows the stale-RESCHEDULED arm may release; a pure row-lock pass. */
const MAX_STALE_SLOT_RELEASES = 200;
/** Unpaid trials per run. */
const MAX_UNPAID_TRIALS = 25;
/** Lapsed proposals per run; each takes the appointment lock and a restore. */
const MAX_RESCHEDULE_PROPOSALS = 25;
/** Tentative slots per run; a cheap soft cancel behind an expensive read. */
const MAX_TENTATIVE_SLOTS = 200;
/** QUALIFYING referrals per run; one Serializable transaction each. */
const MAX_REFERRAL_VESTS = 50;
/** Expired credits per breakage run; one Serializable transaction each. */
const MAX_REFERRAL_BREAKAGE = 500;
/** Payouts minted per rail per batch slice; each is one transaction. */
const MAX_PAYOUT_BATCH_UNITS = 10;
/** Disbursements per rail per run; each is a gateway round trip. */
const MAX_PAYOUT_DISBURSEMENTS = 5;
/** Org invoice rollups per run; each is one Serializable transaction. */
const MAX_ACCRUAL_ROLLUPS = 10;
/** Per-row claims for the daily org billing and contract jobs. */
const MAX_ORG_LIFECYCLE_CLAIMS = 25;
/** IRN submissions per run; each is a GSP round trip. */
const MAX_IRP_UPLOADS = 10;
/** Stuck payouts per model per run; each costs up to two RazorpayX calls. */
const MAX_STUCK_PAYOUT_POLLS = 5;
/** Payouts per reconcile cohort per run (three cohorts); one RazorpayX GET each. */
const MAX_PAYOUT_STATUS_POLLS = 8;
/** Consumer invoices the GST register healer may mint per run; one transaction each. */
const MAX_GST_HEALER_MINTS = 25;
/** Un-invoiced consumer payments minted per run; one transaction each. */
const MAX_CONSUMER_INVOICE_HEALS = 25;
/** Document rows a single purge run may process; each costs one storage delete. */
const MAX_DOCUMENT_PURGE_ROWS = 200;
/** Pending standalone purchases per rail per run; up to two Razorpay calls each. */
const MAX_STANDALONE_PURCHASE_CHECKS = 5;
/** Digital product rows per storage arm per run; one R2 delete each. */
const MAX_DIGITAL_PRODUCT_STORAGE_ROWS = 25;

/**
 * Registry of `/api/cleanup/[job]` HTTP twins and the console's job list.
 *
 * Each entry is annotated with `@cleanup-twin <slug>` and lazily imports its
 * job module inside `run` so:
 * 1. Invoking one cleanup route does not load the other job modules.
 * 2. `__tests__/maintenance/cron-lock-registry.test.ts` can statically inspect
 *    each slug's `job:` literal and imported core module.
 */
export const CLEANUP_JOB_BUILDERS: Record<string, CleanupJobEntry> = {
  // @cleanup-twin consent-retention-sweeper
  "consent-retention-sweeper": {
    meta: {
      title: "Consent retention slice",
      description:
        "Examine one expired-retention slice; deletion requires the existing delete gate",
      operatorDescription:
        "Checks for consent records kept past their retention period, and deletes them only when deletion is turned on for the run",
      category: "Compliance",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a week; a probe would save at most 4 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "consent-retention-sweeper",
        run: async (req, { startedAt }) => {
          const { runConsentRetentionSweeper } =
            await import("@/lib/compliance/consent-retention");
          return runConsentRetentionSweeper({
            limit: parseLimitParamOrDefault(req, 100),
            startedAt,
            delete: parseDeleteFlag(req),
          });
        },
        items: (r) => ({ processed: r.expiredSampled }),
        failureMessage: "Consent retention slice failed",
      }),
  },
  // @cleanup-twin databreach-deadline-alerts
  "databreach-deadline-alerts": {
    meta: {
      title: "Breach deadline alerts",
      description:
        "Stage the next bounded recipient slice of the oldest unfinished deadline digest",
      operatorDescription:
        "Emails admins about data breaches whose reporting deadline is near or has passed",
      category: "Compliance",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasDataBreachDeadlineWork } =
          await import("@/lib/compliance/databreach-deadline-alerts");
        return hasDataBreachDeadlineWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "databreach-deadline-alerts",
        run: async (req, { startedAt }) => {
          const { runDataBreachDeadlineAlerts } =
            await import("@/lib/compliance/databreach-deadline-alerts");
          return runDataBreachDeadlineAlerts({
            limit: parseLimitParamOrDefault(req, 5),
            startedAt,
          });
        },
        items: (r) => ({ processed: r.atRisk }),
        failureMessage: "Data breach deadline alert staging failed",
      }),
  },
  // @cleanup-twin prune-system-events
  "prune-system-events": {
    meta: {
      title: "Prune system events",
      description:
        "Remove one oldest-first slice of system events past 400 days, keeping each state-bearing key's newest event",
      operatorDescription: "Deletes system event history older than 400 days",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due four times a day in its retention window; a probe would save at most 120 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "prune-system-events",
        run: async (req, { startedAt }) => {
          const { pruneSystemEvents } =
            await import("@/lib/observability/system-event-retention");
          return pruneSystemEvents({
            limit: parseLimitParamOrDefault(req, 100),
            startedAt,
          });
        },
        failureMessage: "System event retention slice failed",
      }),
  },

  // @cleanup-twin abandoned-org-top-ups
  "abandoned-org-top-ups": {
    meta: {
      title: "Abandoned org top-ups",
      description:
        "Reap unpaid organisation wallet top-up orders and confirm late captures",
      operatorDescription:
        "Closes unpaid organisation wallet top-up orders, and credits the ones that were paid late",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAbandonedOrgTopUpWork } =
          await import("@/scripts/cleanup/cleanup-abandoned-org-top-ups");
        return hasAbandonedOrgTopUpWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "cleanup-abandoned-org-top-ups",
        run: async (req) => {
          const { cleanupAbandonedOrgTopUps } =
            await import("@/scripts/cleanup/cleanup-abandoned-org-top-ups");
          // One gateway read per row, so an unparameterised call stays bounded too.
          return cleanupAbandonedOrgTopUps({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
          });
        },
        summarize: (r) => ({
          reaped: r.reaped,
          confirmed: r.confirmed,
          kept: r.kept,
          errors: r.errors.length,
          graceHours: r.graceHours,
          success: r.success,
        }),
        unauthorizedMessage:
          "Please provide a valid authorization header with the CRON_SECRET",
        items: (r) => ({ processed: r.reaped + r.confirmed + r.kept }),
        failureMessage: "Cleanup failed",
      }),
  },

  // @cleanup-twin abandoned-payments
  "abandoned-payments": {
    meta: {
      title: "Abandoned payments",
      description:
        "Expire abandoned checkouts and lapsed approval pay-links, and remind payers who owe one",
      operatorDescription:
        "Expires abandoned checkouts and lapsed payment links, and reminds payers who still owe a payment",
      category: "Payments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAbandonedPaymentWork } =
          await import("@/scripts/payments/cleanup-abandoned-payments");
        return hasAbandonedPaymentWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "cleanup-abandoned-payments",
        run: async (req, { startedAt }) => {
          const {
            cleanupAbandonedPayments,
            cleanupExpiredApprovalPendingPayments,
            remindApprovalPaymentsDue,
          } = await import("@/scripts/payments/cleanup-abandoned-payments");
          // The limit is one round's bite, split across the three passes; each pass loops its bite until its share of the start budget.
          const limit = parseLimitParam(req);
          const perPass: Array<number | undefined> =
            limit === undefined
              ? [undefined, undefined, undefined]
              : (() => {
                  const first = Math.ceil(limit / 3);
                  const second = Math.ceil((limit - first) / 2);
                  return [first, second, limit - first - second];
                })();
          const paymentResult = await cleanupAbandonedPayments({
            limit: perPass[0],
            startedAt,
          });
          const consultationResult =
            await cleanupExpiredApprovalPendingPayments({
              limit: perPass[1],
              startedAt,
            });
          const reminderResult = await remindApprovalPaymentsDue({
            limit: perPass[2],
            startedAt,
          });
          const overallSuccess =
            paymentResult.success &&
            consultationResult.success &&
            reminderResult.success;
          return {
            paymentCleanup: paymentResult,
            consultationCleanup: consultationResult,
            paymentReminders: reminderResult,
            overallSuccess,
          };
        },
        summarize: (r) => ({
          paymentSuccess: r.paymentCleanup.success,
          consultationSuccess: r.consultationCleanup.success,
          reminderSuccess: r.paymentReminders.success,
          errorCount:
            r.paymentCleanup.errors.length +
            r.consultationCleanup.errors.length +
            r.paymentReminders.errors.length,
        }),
        status: (r) =>
          statusFor(
            { success: r.overallSuccess },
            r.paymentCleanup.errors.length +
              r.consultationCleanup.errors.length +
              r.paymentReminders.errors.length >
              0,
          ),
        unauthorizedMessage:
          "Please provide a valid authorization header with the CRON_SECRET",
        items: (r) => ({
          processed:
            r.paymentCleanup.totalProcessed +
            r.consultationCleanup.totalProcessed +
            r.paymentReminders.totalProcessed,
        }),
        failureMessage: "Cleanup job failed",
      }),
  },

  // @cleanup-twin alert-orphaned-payments
  "alert-orphaned-payments": {
    meta: {
      title: "Orphaned payment alert",
      description:
        "Find succeeded payments with no booking and raise a critical alert",
      operatorDescription:
        "Alerts the team when a successful payment has no booking",
      category: "Alerts",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasOrphanedPaymentAlertWork } =
          await import("@/scripts/alerts/alert-orphaned-payments");
        return hasOrphanedPaymentAlertWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "alert-orphaned-payments",
        run: async (req) => {
          const { alertOrphanedPayments } =
            await import("@/scripts/alerts/alert-orphaned-payments");
          return alertOrphanedPayments({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          totalOrphaned: r.totalOrphaned,
          criticalCount: r.criticalCount,
          totalAmount: r.totalAmount,
          sideChargeCount: r.sideChargeCount,
        }),
        status: (r) => (r.totalOrphaned > 0 ? 500 : 200),
        items: (r) => ({ processed: r.totalOrphaned }),
        failureMessage: "Failed to check for orphaned payments",
      }),
  },

  // @cleanup-twin advance-program-cycles
  "advance-program-cycles": {
    meta: {
      title: "Advance program cycles",
      description:
        "Roll organisation program assignments into their next cycle",
      operatorDescription:
        "Moves organisation program assignments into their next cycle",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAdvanceProgramCyclesWork } =
          await import("@/jobs/billing/advance-program-cycles");
        return hasAdvanceProgramCyclesWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "advance-program-cycles",
        run: async (req) => {
          const { runAdvanceProgramCycles } =
            await import("@/jobs/billing/advance-program-cycles");
          return runAdvanceProgramCycles({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
            windowStart: parseWindowStartParam(req),
          });
        },
        status: (r) => statusFor({}, r.failed > 0),
        failureMessage: "Failed to advance program cycles",
      }),
  },

  // @cleanup-twin appointment-reminders
  "appointment-reminders": {
    meta: {
      title: "Appointment reminders",
      description:
        "Send the 24-hour, 1-hour and 15-minute session reminders, each host's daily seats-sold summary and the reminder that a class's dates run low",
      operatorDescription:
        "Sends session reminders, each host's daily count of people who joined, and a reminder when a class is running out of dates",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAppointmentReminderWork } =
          await import("@/scripts/appointments/send-appointment-reminders");
        if (await hasAppointmentReminderWork(db, now, outOfTime)) return true;
        const { hasSeatsSoldSummaryWork } =
          await import("@/lib/booking/seats-sold-summary");
        if (await hasSeatsSoldSummaryWork(db, now, outOfTime)) return true;
        const { hasClassDatesLowWork } =
          await import("@/lib/booking/class-dates-low");
        return hasClassDatesLowWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "appointment-reminders",
        run: async (req, { startedAt }) => {
          const { sendAppointmentReminders } =
            await import("@/scripts/appointments/send-appointment-reminders");
          return sendAppointmentReminders({
            pageSize: parseLimitParamOrDefault(req, REMINDER_SESSIONS_PER_PAGE),
            startedAt,
          });
        },
        summarize: (r) => ({
          reminders24h: r.reminders24h,
          reminders1h: r.reminders1h,
          reminders15m: r.reminders15m,
          seatsSoldSummaries: r.seatsSoldSummaries,
          classDatesReminders: r.classDatesReminders,
        }),
        items: (r) => ({
          processed:
            r.reminders24h +
            r.reminders1h +
            r.reminders15m +
            r.seatsSoldSummaries +
            r.classDatesReminders,
        }),
        failureMessage: "Failed to send appointment reminders",
      }),
  },

  // @cleanup-twin archive-webhook-events
  "archive-webhook-events": {
    meta: {
      title: "Archive webhook events",
      description:
        "Delete webhook events past one calendar year and terminal outbound deliveries past 30 days",
      operatorDescription:
        "Deletes incoming webhook records older than a year and finished outgoing webhook deliveries older than 30 days",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a week; a probe would save at most 4 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "archive-webhook-events",
        run: async (_req, { startedAt }) => {
          const { archiveWebhookEvents } =
            await import("@/scripts/cleanup/archive-webhook-events");
          return archiveWebhookEvents({ startedAt });
        },
        items: (r) => ({ processed: r.totalDeleted }),
        summarize: (r) => ({
          hasMore: r.hasMore,
          webhookEventsDeleted: r.webhookEventsDeleted,
          outboundDeliveriesDeleted: r.outboundDeliveriesDeleted,
          totalDeleted: r.totalDeleted,
        }),
        failureMessage: "Failed to archive webhook events",
      }),
  },

  // @cleanup-twin auth-tokens
  "auth-tokens": {
    meta: {
      title: "Auth token cleanup",
      description:
        "Delete expired verification tokens and sessions (logged to the access log first), access-log rows 180 days after their session ended, and stale invitations",
      operatorDescription:
        "Deletes expired sign-in sessions and verification links, old access-log entries and stale invitations",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; a probe would save at most 30 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "cleanup-auth-tokens",
        run: async (req, { startedAt }) => {
          const { cleanupAuthTokens } =
            await import("@/lib/auth/cleanup-auth-tokens");
          return cleanupAuthTokens({ limit: parseLimitParam(req), startedAt });
        },
        summarize: (r) => ({
          hasMore: r.hasMore,
          verificationTokensDeleted: r.verificationTokensDeleted,
          sessionsDeleted: r.sessionsDeleted,
          accessLogsDeleted: r.accessLogsDeleted,
          idempotencyRecordsDeleted: r.idempotencyRecordsDeleted,
          staleInvitationsExpired: r.staleInvitationsExpired,
          totalCleaned: r.totalCleaned,
        }),
        failureMessage: "Failed to cleanup auth tokens",
      }),
  },

  // @cleanup-twin catch-up-review-scores
  "catch-up-review-scores": {
    meta: {
      title: "Catch up review scores",
      description:
        "Recompute the score of each expert whose reviewed booking had a refund settle, a chargeback lost or its credits given back since the score was last computed, or whose score predates the current scoring rules",
      operatorDescription:
        "Updates expert review scores after refunds, lost chargebacks and returned credits, so a refunded booking stops counting",
      category: "Refunds",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; a probe would save at most 30 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "catch-up-review-scores",
        run: async (req) => {
          const { catchUpReviewScores } =
            await import("@/lib/reviews-score-catch-up");
          return catchUpReviewScores({
            limit: parseLimitParamOrDefault(req, 50),
          });
        },
        summarize: (r) => ({
          found: r.found,
          recomputed: r.recomputed,
          failed: r.failed,
          hasMore: r.hasMore,
          checkpoint: r.checkpoint,
        }),
        items: (r) => ({ processed: r.recomputed, errors: r.failed }),
        failureMessage: "Failed to catch up review scores",
      }),
  },

  // @cleanup-twin auto-renew-contracts
  "auto-renew-contracts": {
    meta: {
      title: "Auto-renew contracts",
      description: "Renew organisation contracts due for automatic renewal",
      operatorDescription:
        "Renews organisation contracts that are set to renew automatically",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAutoRenewContractsWork } =
          await import("@/jobs/contracts/auto-renew-contracts");
        return hasAutoRenewContractsWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "auto-renew-contracts",
        run: async (req) => {
          const { runAutoRenewContracts } =
            await import("@/jobs/contracts/auto-renew-contracts");
          return runAutoRenewContracts({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
            windowStart: parseWindowStartParam(req),
          });
        },
        status: (r) => statusFor({}, r.failed > 0),
        failureMessage: "Failed to auto-renew contracts",
      }),
  },

  // A financial job (it stamps class-end refunds owed): fail-closed, and held in degraded maintenance.
  // @cleanup-twin auto-complete-appointments
  "auto-complete-appointments": {
    meta: {
      title: "Auto-complete appointments",
      description: "Move finished sessions to completed after they end",
      operatorDescription: "Marks sessions as completed after they end",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAutoCompleteWork } =
          await import("@/scripts/appointments/auto-complete-appointments");
        return hasAutoCompleteWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "auto-complete-appointments",
        run: async (req, { startedAt }) => {
          const { autoCompleteAppointments } =
            await import("@/scripts/appointments/auto-complete-appointments");
          const limit = parseLimitParamOrDefault(
            req,
            MAX_AUTO_COMPLETE_PER_PASS,
          );
          return autoCompleteAppointments({
            maxParents: limit,
            maxSlotOutcomes: limit,
            startedAt,
          });
        },
        summarize: (r) => ({
          webinarsCompleted: r.webinarsCompleted,
          classesCompleted: r.classesCompleted,
          consultationsCompleted: r.consultationsCompleted,
          mentorshipsCompleted: r.mentorshipsCompleted,
          trialsCompleted: r.trialsCompleted,
          sessionsCompleted: r.sessionsCompleted,
          sessionsVoided: r.sessionsVoided,
          sessionsUnverified: r.sessionsUnverified,
          classEndSeatsOwed: r.classEndSeatsOwed,
          classEndOwedPaise: r.classEndOwedPaise,
          classEndCreditSeatsEscalated: r.classEndCreditSeatsEscalated,
          oldestUndecidedSessionMinutes: r.oldestUndecidedSessionMinutes,
          needsHumanSessions: r.needsHumanSessions,
          oldestNeedsHumanMinutes: r.oldestNeedsHumanMinutes,
        }),
        items: (r) => ({
          processed:
            r.webinarsCompleted +
            r.classesCompleted +
            r.consultationsCompleted +
            r.mentorshipsCompleted +
            r.trialsCompleted +
            r.sessionsCompleted +
            r.sessionsVoided +
            r.sessionsUnverified +
            r.classEndSeatsOwed,
        }),
        failureMessage: "Failed to auto-complete appointments",
      }),
  },

  // @cleanup-twin drain-admin-run-requests
  "drain-admin-run-requests": {
    meta: {
      title: "Retry run requests",
      description:
        "Retry admin Run-now requests whose dispatch was lost or whose run crashed",
      operatorDescription:
        "Retries a Run now request that did not start or did not finish",
      category: "Reconciliation",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAdminRunRequestWork } =
          await import("@/lib/cron/admin-run-requests");
        return hasAdminRunRequestWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "drain-admin-run-requests",
        run: async (req, { startedAt }) => {
          const { drainAdminRunRequests } =
            await import("@/lib/cron/admin-run-requests");
          return drainAdminRunRequests({
            limit: parseLimitParam(req),
            startedAt,
          });
        },
        items: (r) => ({ processed: r.picked }),
        failureMessage: "Admin run request drain failed",
      }),
  },

  // @cleanup-twin create-payout-batch
  "create-payout-batch": {
    meta: {
      title: "Create payout batch",
      description: "Mint the weekly expert and organisation payout batch",
      operatorDescription:
        "Creates the weekly payouts for experts and organisations",
      category: "Payouts",
      manualRun: "after",
    },
    idle: {
      alwaysRun:
        "Due only in the Monday window; a probe would save at most 48 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "create-payout-batch",
        run: async (req, { startedAt }) => {
          const { runCreatePayoutBatches } =
            await import("@/lib/payments/payouts/scheduled-runs");
          // An admin-started batch names its maker, so maker-checker keeps that admin off its approval.
          return runCreatePayoutBatches({
            limit: parseLimitParamOrDefault(req, MAX_PAYOUT_BATCH_UNITS),
            windowStart: parseWindowStartParam(req),
            createdBy: adminActorId(),
            startedAt,
          });
        },
        summarize: (r) => ({
          batchId: r.batchId,
          expertPayoutsMinted: r.expertPayoutsMinted,
          orgPayoutsCreated: r.org.payoutsCreated,
          failed: r.failed,
          remaining: r.remaining,
          notice: r.notice,
        }),
        status: (r) => statusFor(r, r.failed > 0),
        items: (r) => ({
          processed: r.expertPayoutsMinted + r.org.payoutsCreated,
        }),
        failureMessage: "Failed to create payout batch",
      }),
  },

  // @cleanup-twin detect-expert-no-shows
  "detect-expert-no-shows": {
    meta: {
      title: "Detect expert no-shows",
      description: "Propose a no-show on sessions the expert never joined",
      operatorDescription:
        "Flags sessions the expert never joined as a possible no-show",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasExpertNoShowWork } =
          await import("@/scripts/appointments/detect-expert-no-shows");
        return hasExpertNoShowWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "detect-expert-no-shows",
        run: async (req, { startedAt }) => {
          const { detectExpertNoShows } =
            await import("@/scripts/appointments/detect-expert-no-shows");
          return detectExpertNoShows({
            maxCandidates: parseLimitParamOrDefault(
              req,
              MAX_NO_SHOW_CANDIDATES,
            ),
            startedAt,
          });
        },
        summarize: (r) => ({
          detected: r.detected,
          unsettled: r.unsettled,
        }),
        items: (r) => ({ processed: r.detected }),
        failureMessage: "Failed to detect expert no-shows",
      }),
  },

  // @cleanup-twin drain-webhook-outbox
  "drain-webhook-outbox": {
    meta: {
      title: "Deliver organisation webhooks",
      description: "Deliver queued organisation webhooks",
      operatorDescription: "Delivers queued webhooks to organisations",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasOutboundWebhookWork } =
          await import("@/scripts/cleanup/dispatch-outbound-webhooks");
        return hasOutboundWebhookWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "drain-webhook-outbox",
        run: async (req) => {
          const { dispatchOutboundWebhooks } =
            await import("@/scripts/cleanup/dispatch-outbound-webhooks");
          return dispatchOutboundWebhooks({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          succeeded: r.succeeded,
          retried: r.retried,
          failed: r.failed,
        }),
        unauthorizedMessage: "Provide a valid Bearer CRON_SECRET",
        failureMessage: "Dispatch tick failed",
      }),
  },

  // @cleanup-twin drain-notification-outbox
  "drain-notification-outbox": {
    meta: {
      title: "Send in-app notifications",
      description: "Relay queued notifications to Novu",
      operatorDescription: "Sends queued in-app notifications",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasNotificationOutboxWork } =
          await import("@/jobs/notifications/drain-notification-outbox");
        return hasNotificationOutboxWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "drain-notification-outbox",
        run: async (req) => {
          const { drainNotificationOutbox } =
            await import("@/jobs/notifications/drain-notification-outbox");
          return drainNotificationOutbox({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          sent: r.sent,
          retried: r.retried,
          deadLettered: r.deadLettered,
          expired: r.expired,
          errors: r.errors.length,
        }),
        status: (r) => (r.errors.length > 0 ? 500 : 200),
        unauthorizedMessage: "Provide a valid Bearer CRON_SECRET",
        failureMessage: "Notification outbox drain failed",
      }),
  },

  // @cleanup-twin novu-step-failure-probe
  "novu-step-failure-probe": {
    meta: {
      title: "Failed in-app notifications check",
      description:
        "Read Novu's activity feed for in-app steps that failed after acceptance and dead-letter them for review",
      operatorDescription:
        "Finds in-app notifications that failed after they were accepted, and lists them for review",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Reads a time window of Novu's activity feed; no local queue.",
    },
    build: () =>
      cleanupRoute({
        job: "novu-step-failure-probe",
        run: async () => {
          const { probeNovuStepFailures } =
            await import("@/jobs/notifications/novu-step-failure-probe");
          return probeNovuStepFailures();
        },
        summarize: (r) => ({
          scanned: r.scanned,
          pages: r.pages,
          failedSteps: r.failedSteps,
          inserted: r.inserted,
          unmatched: r.unmatched,
          truncated: r.truncated,
          skipped: r.skipped,
        }),
        items: (r) => ({ processed: r.scanned }),
        needsAttention: (r) => r.truncated,
        failureMessage: "Novu step failure probe failed",
      }),
  },

  // @cleanup-twin dunning
  dunning: {
    meta: {
      title: "Dunning",
      description: "Chase overdue organisation invoices",
      operatorDescription:
        "Sends overdue notices and reminders for unpaid organisation invoices",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due three times a day in its window; a probe would save at most 90 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "dunning",
        run: async (req) => {
          const { runDunning } = await import("@/jobs/billing/dunning");
          return runDunning({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
            windowStart: parseWindowStartParam(req),
          });
        },
        status: (r) => statusFor({}, r.failed > 0),
        items: (r) => ({ processed: r.scannedStage1 + r.scannedStage2 }),
        failureMessage: "Failed to run dunning",
      }),
  },

  // @cleanup-twin expire-contracts
  "expire-contracts": {
    meta: {
      title: "Expire contracts",
      description: "End organisation contracts past their term",
      operatorDescription:
        "Ends organisation contracts that have passed their term",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasExpireContractsWork } =
          await import("@/jobs/contracts/expire-contracts");
        return hasExpireContractsWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "expire-contracts",
        run: async (req) => {
          const { runExpireContracts } =
            await import("@/jobs/contracts/expire-contracts");
          return runExpireContracts({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
            windowStart: parseWindowStartParam(req),
          });
        },
        failureMessage: "Failed to expire contracts",
      }),
  },

  // @cleanup-twin expire-recordings
  "expire-recordings": {
    meta: {
      title: "Expire recordings",
      description:
        "Queue recording retention, expiry notices, abandoned upload and recordings bucket cleanup",
      operatorDescription:
        "Removes recordings past their retention period, sends expiry notices and clears abandoned uploads",
      category: "Recordings",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Pages the recordings bucket, which no database probe can see; due three times a day in its window.",
    },
    build: () =>
      cleanupRoute({
        job: "expire-recordings",
        run: async () => {
          const { dispatchBackgroundJob } =
            await import("@/lib/cron/dispatch-background");
          return dispatchBackgroundJob("expire-recordings");
        },
        status: () => 202,
        failureMessage: "Stream lifecycle dispatch failed",
      }),
  },

  // @cleanup-twin expire-onboarding-drafts
  "expire-onboarding-drafts": {
    meta: {
      title: "Expire onboarding drafts",
      description: "Delete abandoned onboarding drafts",
      operatorDescription: "Deletes abandoned onboarding drafts",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a week; a probe would save at most 4 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "expire-onboarding-drafts",
        run: async (req, { startedAt }) => {
          const { expireOnboardingDrafts } =
            await import("@/scripts/cleanup/expire-onboarding-drafts");
          return expireOnboardingDrafts({
            limit: parseLimitParam(req),
            startedAt,
          });
        },
        summarize: (r) => ({ deleted: r.deleted, hasMore: r.hasMore }),
        items: (r) => ({ processed: r.deleted }),
        failureMessage: "Failed to expire onboarding drafts",
      }),
  },

  // @cleanup-twin expire-referral-credits
  "expire-referral-credits": {
    meta: {
      title: "Expire referral credits",
      description:
        "Post breakage for expired referral credits, and email people whose credit ends soon",
      operatorDescription:
        "Writes off referral credits that have expired, and emails people whose credit ends soon",
      category: "Earnings",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due only on the 1st of the month; a probe would save at most 3 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "expire-referral-credits",
        run: async (req) => {
          const { runExpireReferralCredits } =
            await import("@/lib/referrals/vesting");
          return runExpireReferralCredits({
            limit: parseLimitParamOrDefault(req, MAX_REFERRAL_BREAKAGE),
          });
        },
        summarize: (r) => ({
          expired: r.expired,
          warned: r.warned,
          breakagePaise: r.breakagePaise,
          failed: r.failed,
        }),
        items: (r) => ({ processed: r.expired }),
        failureMessage: "Failed to expire referral credits",
      }),
  },

  // @cleanup-twin expire-stale-requests
  "expire-stale-requests": {
    meta: {
      title: "Expire stale requests",
      description:
        "Expire unanswered requests and refund approved requests that were never scheduled",
      operatorDescription:
        "Expires booking requests nobody answered, and refunds approved requests that were never scheduled",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasStaleRequestWork } =
          await import("@/scripts/appointments/expire-stale-requests");
        return hasStaleRequestWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "expire-stale-requests",
        run: async (req, { startedAt }) => {
          const { expireStaleRequests } =
            await import("@/scripts/appointments/expire-stale-requests");
          return expireStaleRequests({
            limits: {
              maxRequests: parseLimitParamOrDefault(
                req,
                MAX_STALE_REQUESTS_PER_ARM,
              ),
              maxSlotReleases: MAX_STALE_SLOT_RELEASES,
            },
            startedAt,
          });
        },
        summarize: (r) => ({
          consultationsExpired: r.consultationsExpired,
          parkedConsultationsCancelled: r.parkedConsultationsCancelled,
          mentorshipsExpired: r.mentorshipsExpired,
          mentorshipNudgesSent: r.mentorshipNudgesSent,
          requestExpiryAlertsSent: r.requestExpiryAlertsSent,
          paymentPendingExpired: r.paymentPendingExpired,
          backupInterestExpired: r.backupInterestExpired,
          eventWaitlistExpired: r.eventWaitlistExpired,
          unallocatedHasMore: r.unallocatedHasMore,
          unallocatedRefundsDeferred: r.unallocatedRefundsDeferred,
        }),
        items: (r) => ({
          processed:
            r.consultationsExpired +
            r.parkedConsultationsCancelled +
            r.mentorshipsExpired +
            r.paymentPendingExpired +
            r.backupInterestExpired +
            r.eventWaitlistExpired,
        }),
        failureMessage: "Failed to expire stale requests",
      }),
  },

  // @cleanup-twin expire-unpaid-trials
  "expire-unpaid-trials": {
    meta: {
      title: "Expire unpaid trials",
      description: "Cancel paid trials whose pay window ended unpaid",
      operatorDescription: "Cancels paid trials that were not paid for in time",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasUnpaidTrialWork } =
          await import("@/scripts/trials/expire-unpaid-trials");
        return hasUnpaidTrialWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "expire-unpaid-trials",
        run: async (req) => {
          const { expireUnpaidTrials } =
            await import("@/scripts/trials/expire-unpaid-trials");
          return expireUnpaidTrials({
            maxTrials: parseLimitParamOrDefault(req, MAX_UNPAID_TRIALS),
          });
        },
        summarize: (r) => ({
          trialsExpired: r.trialsExpired,
          parkedTrialsEnded: r.parkedTrialsEnded,
        }),
        items: (r) => ({ processed: r.trialsExpired + r.parkedTrialsEnded }),
        failureMessage: "Failed to expire unpaid trial sessions",
      }),
  },

  // @cleanup-twin expire-stale-collaborator-invites
  "expire-stale-collaborator-invites": {
    meta: {
      title: "Expire collaborator invites",
      description:
        "Expire collaborator invitations nobody answered, remind each invitee once before theirs lapses, and end teams left on a closed organisation's plans",
      operatorDescription:
        "Expires collaborator invitations nobody answered, after one reminder to the invitee, and ends teams left on a closed organisation's plans",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; a probe would save at most 30 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "expire-stale-collaborator-invites",
        run: async (req) => {
          const { sweepCollaborations } =
            await import("@/lib/collaborators/cleanup");
          return sweepCollaborations(parseLimitParamOrDefault(req, 50));
        },
        summarize: (r) => ({
          expired: r.expired,
          reminded: r.reminded,
          closedTeams: r.closedTeams,
          scanned: r.scanned,
          failed: r.failed,
          hasMore: r.hasMore,
          checkpoint: r.checkpoint,
        }),
        failureMessage: "Failed to expire stale collaborator invites",
      }),
  },

  // @cleanup-twin gst-outward-register-export
  "gst-outward-register-export": {
    meta: {
      title: "GST outward register",
      description:
        "Heal missing tax invoices and export the monthly GST outward register",
      operatorDescription:
        "Creates missing tax invoices and exports the monthly GST outward register",
      category: "Compliance",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "A monthly statutory export in its calendar window; the period is the work.",
    },
    build: () =>
      cleanupRoute({
        job: "gst-outward-register-export",
        run: async (req) => {
          const { runGstOutwardRegisterExport } =
            await import("@/jobs/compliance/gst-outward-register-export");
          return runGstOutwardRegisterExport({
            limit: parseLimitParamOrDefault(req, MAX_GST_HEALER_MINTS),
            period: parseGstPeriodParam(req),
          });
        },
        summarize: (r) => ({
          period: r.period,
          storagePath: r.storagePath,
          mintedByHealer: r.mintedByHealer,
          withoutInvoice: r.withoutInvoice,
          documentCount: r.documentCount,
          warnings: r.warnings,
        }),
        status: () => 200,
        items: (r) => ({ processed: r.documentCount }),
        failureMessage: "Failed to export the GST outward-supplies register",
      }),
  },

  // @cleanup-twin generate-subscription-invoices
  "generate-subscription-invoices": {
    meta: {
      title: "Subscription invoices",
      description: "Generate due organisation subscription invoices",
      operatorDescription:
        "Issues organisation subscription invoices when they fall due",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Surfaces a bad supplier GSTIN on every slot of its daily window.",
    },
    build: () =>
      cleanupRoute({
        job: "generate-subscription-invoices",
        run: async (req) => {
          const { runGenerateSubscriptionInvoices } =
            await import("@/jobs/billing/generate-subscription-invoices");
          return runGenerateSubscriptionInvoices({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
            windowStart: parseWindowStartParam(req),
          });
        },
        status: (r) => statusFor({}, r.failed > 0),
        items: (r) => ({ processed: r.generated + r.skipped }),
        failureMessage: "Failed to generate subscription invoices",
      }),
  },

  // @cleanup-twin handle-stuck-payouts
  "handle-stuck-payouts": {
    meta: {
      title: "Handle stuck payouts",
      description:
        "Query the gateway for payouts stuck in processing and settle or retry them",
      operatorDescription:
        "Asks the payment gateway about payouts stuck in processing, and settles or retries them",
      category: "Payouts",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasStuckPayoutWork } =
          await import("@/scripts/payouts/handle-stuck-payouts");
        return hasStuckPayoutWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "handle-stuck-payouts",
        run: async (req, { startedAt }) => {
          const { handleStuckPayouts } =
            await import("@/scripts/payouts/handle-stuck-payouts");
          return handleStuckPayouts({
            limit: parseLimitParamOrDefault(req, MAX_STUCK_PAYOUT_POLLS),
            startedAt,
          });
        },
        summarize: (r) => ({
          totalProcessed: r.totalProcessed,
          reconciledCount: r.reconciledCount,
          retriedCount: r.retriedCount,
          failedCount: r.failedCount,
          notice: r.notice,
        }),
        failureMessage: "Failed to handle stuck payouts",
      }),
  },

  // @cleanup-twin heal-consumer-invoices
  "heal-consumer-invoices": {
    meta: {
      title: "Create missing tax invoices",
      description:
        "Mint missing consumer tax invoices for captured, unrefunded payments",
      operatorDescription:
        "Creates tax invoices that are missing for paid, unrefunded payments",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due four times a day; a probe would save at most 120 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "heal-consumer-invoices",
        run: async (req, { startedAt }) => {
          const { healConsumerInvoices } =
            await import("@/lib/payments/billing/consumer-invoice-healer");
          return healConsumerInvoices({
            limit: parseLimitParamOrDefault(req, MAX_CONSUMER_INVOICE_HEALS),
            startedAt,
          });
        },
        status: (r) => statusFor({}, r.failed > 0),
        failureMessage: "Failed to heal consumer tax invoices",
      }),
  },

  // @cleanup-twin irp-uploader
  "irp-uploader": {
    meta: {
      title: "IRP uploader",
      description: "Register pending e-invoices with the government portal",
      operatorDescription:
        "Registers pending e-invoices with the government invoice portal",
      category: "Compliance",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "An unconfigured GSP records a config skip on every run; an idle skip would hide it.",
    },
    build: () =>
      cleanupRoute({
        job: "irp-uploader",
        run: async (req) => {
          const { runIrpUploader } =
            await import("@/jobs/compliance/irp-uploader");
          return runIrpUploader({
            limit: parseLimitParamOrDefault(req, MAX_IRP_UPLOADS),
            windowStart: parseWindowStartParam(req),
          });
        },
        status: (r) => statusFor({}, r.failed > 0),
        failureMessage: "Failed to upload invoices to the IRP",
      }),
  },

  // @cleanup-twin msme-payment-alerts
  "msme-payment-alerts": {
    meta: {
      title: "MSME payment alerts",
      description:
        "Send the daily digest of MSME vendor payments nearing the statutory deadline",
      operatorDescription:
        "Sends the daily list of MSME vendor payments nearing their legal deadline",
      category: "Compliance",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; a probe would save at most 30 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "msme-payment-alerts",
        run: async () => {
          const { runMsmePaymentAlerts } =
            await import("@/jobs/compliance/msme-payment-alerts");
          return runMsmePaymentAlerts();
        },
        items: (r) => ({ processed: r.atRisk }),
        failureMessage: "Failed to send MSME payment alerts",
      }),
  },

  // @cleanup-twin large-action-digest
  "large-action-digest": {
    meta: {
      title: "Large-action digest",
      description:
        "Email the admins the previous IST day's large money actions from the ops log, once per admin and day",
      operatorDescription:
        "Emails the admins yesterday's large money actions; rerun a failed run the same day, as the next run covers only the next day",
      category: "Alerts",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; it reads one day of the ops log.",
    },
    build: () =>
      cleanupRoute({
        job: "large-action-digest",
        run: async () => {
          const { runLargeActionDigest } =
            await import("@/lib/backoffice/large-action-digest");
          return runLargeActionDigest();
        },
        status: (r) => statusFor({}, r.failed > 0),
        items: (r) => ({ processed: r.sent }),
        failureMessage: "Failed to send the large-action digest",
      }),
  },

  // @cleanup-twin ops-digest
  "ops-digest": {
    meta: {
      title: "Daily ops digest",
      description:
        "Email the daily operations digest to the observability inbox, then ping its Better Stack heartbeat",
      operatorDescription: "Emails the daily operations summary to the team",
      category: "Alerts",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Sent every day: its arrival is the signal.",
    },
    build: () =>
      cleanupRoute({
        job: "ops-digest",
        run: async () => {
          const { withCronLock } = await import("@/lib/cron/with-cron-lock");
          const { runOpsDigest } =
            await import("@/lib/observability/ops-digest");
          // Fail-open: read-only, and a repeat costs one extra email.
          return withCronLock("ops-digest", { failMode: "open" }, () =>
            runOpsDigest(),
          );
        },
        status: (r) => (r.success ? 200 : 500),
        items: () => ({ processed: 1 }),
        failureMessage: "Failed to build the daily ops digest",
      }),
  },

  // @cleanup-twin process-data-exports
  "process-data-exports": {
    meta: {
      title: "Process data exports",
      description: "Build queued data export files",
      operatorDescription: "Builds the data export files people have requested",
      category: "Compliance",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasDataExportWork } =
          await import("@/scripts/cleanup/process-data-exports");
        return hasDataExportWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "process-data-exports",
        run: async () => {
          const { processDataExports } =
            await import("@/scripts/cleanup/process-data-exports");
          return processDataExports();
        },
        summarize: (r) => ({
          picked: r.picked,
          succeeded: r.succeeded,
          failed: r.failed,
        }),
        items: (r) => ({ processed: r.picked }),
        failureMessage: "Data export tick failed",
      }),
  },

  // @cleanup-twin process-payouts
  "process-payouts": {
    meta: {
      title: "Process payouts",
      description:
        "Disburse approved expert and organisation payouts through RazorpayX",
      operatorDescription:
        "Sends approved payouts to experts and organisations",
      category: "Payouts",
      manualRun: "after",
    },
    idle: {
      alwaysRun:
        "Surfaces a broken payout lock (Redis) or payout config within the hour.",
    },
    build: () =>
      cleanupRoute({
        job: "process-payouts",
        run: async (req) => {
          const { runProcessPayouts } =
            await import("@/lib/payments/payouts/scheduled-runs");
          return runProcessPayouts({
            limit: parseLimitParamOrDefault(req, MAX_PAYOUT_DISBURSEMENTS),
          });
        },
        summarize: (r) => ({
          succeeded: r.succeeded,
          failed: r.failed,
          processed: r.processed,
          orgAdvanced: r.orgAdvanced,
          orgErrors: r.orgErrors,
          retriesMinted: r.retriesMinted,
          retryFailures: r.retryFailures,
          notice: r.notice,
        }),
        status: (r) =>
          statusFor(r, r.failed > 0 || r.orgErrors > 0 || r.retryFailures > 0),
        failureMessage: "Failed to process payouts",
      }),
  },

  // @cleanup-twin prune-audit-logs
  "prune-audit-logs": {
    meta: {
      title: "Prune audit logs",
      description:
        "Remove organisation and console audit rows (8 years money, 2 years other), booking history 3 years after a terminal booking and ledger reports past 2 years; null referral request signals 180 days after a terminal referral and payer hashes 2 years after capture",
      operatorDescription:
        "Deletes audit and booking history once its retention period has passed",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; a probe would save at most 30 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "prune-audit-logs",
        run: async (req, { startedAt }) => {
          const { pruneAuditLogs } =
            await import("@/scripts/cleanup/prune-audit-logs");
          return pruneAuditLogs({ limit: parseLimitParam(req), startedAt });
        },
        items: (r) => ({
          processed:
            r.deleted8y +
            r.deleted2y +
            r.opsActionsDeleted8y +
            r.opsActionsDeleted2y +
            r.opsProposalsDeleted +
            r.bookingHistoryDeleted +
            r.ledgerReportsDeleted +
            r.paymentViewsDeleted +
            r.referralSignalsNulled +
            r.payerSignalsNulled,
          errors: r.errors.length,
        }),
        failureMessage: "Audit prune failed",
      }),
  },

  // @cleanup-twin prune-system-job-executions
  "prune-system-job-executions": {
    meta: {
      title: "Prune job history",
      description:
        "Remove no-op job runs past 14 days and other runs past 180, close stranded runs, and prune admin run requests, messaging, export, cookie, meeting presence, lead, invitation and settled Stream revocation rows",
      operatorDescription:
        "Deletes old job run history and other expired housekeeping records",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due seven times a day in its retention window; a probe would save at most 210 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "prune-system-job-executions",
        run: async (req, { startedAt }) => {
          const { pruneSystemJobExecutions } =
            await import("@/scripts/cleanup/prune-system-job-executions");
          return pruneSystemJobExecutions({
            limit: parseLimitParam(req),
            startedAt,
          });
        },
        summarize: (r) => ({
          pruned: r.pruned,
          noOpRunsPruned: r.noOpRunsPruned,
          stranded: r.stranded,
          adminRunRequestsPruned: r.adminRunRequestsPruned,
          failedEmailsBodyScrubbed: r.failedEmailsBodyScrubbed,
          failedEmailBatchesScrubbed: r.failedEmailBatchesScrubbed,
          failedEmailsPruned: r.failedEmailsPruned,
          failedEmailBatchesPruned: r.failedEmailBatchesPruned,
          notificationOutboxPruned: r.notificationOutboxPruned,
          emailEventsPruned: r.emailEventsPruned,
          dataExportJobsPruned: r.dataExportJobsPruned,
          cookiePreferencesPruned: r.cookiePreferencesPruned,
          unconfirmedNewsletterPruned: r.unconfirmedNewsletterPruned,
          meetingPresencePruned: r.meetingPresencePruned,
          leadsPruned: r.leadsPruned,
          invitationsPruned: r.invitationsPruned,
          streamRevocationRetriesPruned: r.streamRevocationRetriesPruned,
          hasMore: r.hasMore,
        }),
        items: (r) => ({
          processed:
            r.pruned +
            r.adminRunRequestsPruned +
            r.failedEmailsPruned +
            r.failedEmailBatchesPruned +
            r.notificationOutboxPruned +
            r.emailEventsPruned +
            r.dataExportJobsPruned +
            r.cookiePreferencesPruned +
            r.unconfirmedNewsletterPruned +
            r.meetingPresencePruned +
            r.leadsPruned +
            r.invitationsPruned +
            r.streamRevocationRetriesPruned,
        }),
        failureMessage: "System job execution prune failed",
      }),
  },

  // @cleanup-twin purge-unverified-users
  "purge-unverified-users": {
    meta: {
      title: "Purge unverified users",
      description:
        "Delete accounts that never verified their email or never finished onboarding, and erase, after notice, unfinished ones nobody uses",
      operatorDescription:
        "Deletes accounts nobody verified or finished setting up, and unfinished ones unused for 12 months after an email",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; a probe would save at most 30 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "purge-unverified-users",
        run: async (req) => {
          const { purgeUnverifiedUsers, DEFAULT_PURGE_LIMIT } =
            await import("@/lib/auth/purge-unverified-users");
          return purgeUnverifiedUsers({
            limit: parseLimitParamOrDefault(req, DEFAULT_PURGE_LIMIT),
          });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          purged: r.purged,
          failed: r.failed,
          dormantAnnounced: r.dormantAnnounced,
          dormantErased: r.dormantErased,
        }),
        failureMessage: "Failed to purge unverified users",
      }),
  },

  // @cleanup-twin reconcile-disputes
  "reconcile-disputes": {
    meta: {
      title: "Reconcile disputes",
      description:
        "Sync dispute status with Razorpay, track urgent deadlines and import disputes the database does not hold",
      operatorDescription:
        "Updates dispute statuses from the payment gateway, tracks response deadlines and imports disputes we do not hold yet",
      category: "Disputes",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Lists Razorpay's disputes for ones missing or changed here; vendor state, no row marks it.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-disputes",
        run: async (req, { startedAt }) => {
          const { reconcileDisputes } =
            await import("@/scripts/disputes/reconcile-disputes");
          const result = await reconcileDisputes({
            limit: parseLimitParam(req),
            startedAt,
          });
          if (result.urgentCount > 0) {
            console.warn(
              `ALERT: ${result.urgentCount} disputes require immediate attention!`,
            );
          }
          return result;
        },
        summarize: (r) => ({
          totalProcessed: r.totalProcessed,
          reconciledCount: r.reconciledCount,
          urgentCount: r.urgentCount,
          razorpayManualReviewCount: r.razorpayManualReviewCount,
          discovery: r.discovery,
          // Discovery adds its errors last, so the tail always holds them.
          errors: r.errors.slice(-5),
        }),
        items: (r) => ({
          processed: r.totalProcessed,
          errors: r.errors.length,
        }),
        failureMessage: "Failed to reconcile disputes",
      }),
  },

  // @cleanup-twin purge-deleted-documents
  "purge-deleted-documents": {
    meta: {
      title: "Purge deleted documents",
      description:
        "Tombstone session documents past retention, then purge tombstones past the grace window",
      operatorDescription:
        "Deletes session documents past their retention period, after a grace period",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasDocumentPurgeWork } =
          await import("@/lib/documents/document-purge");
        return hasDocumentPurgeWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "purge-deleted-documents",
        run: async (req) => {
          const { purgeDeletedDocuments } =
            await import("@/lib/documents/document-purge");
          return purgeDeletedDocuments(new Date(), {
            limit: parseLimitParamOrDefault(req, MAX_DOCUMENT_PURGE_ROWS),
          });
        },
        summarize: (r) => ({
          tombstoned: r.tombstoned,
          failedTombstones: r.failedTombstones,
          purged: r.purged,
          failedStorage: r.failedStorage,
          failedRows: r.failedRows,
          remaining: r.remaining,
          byReason: r.byReason,
        }),
        status: (r) => statusFor(r),
        items: (r) => ({
          processed: r.tombstoned + r.purged,
          errors: r.failedTombstones + r.failedStorage + r.failedRows,
        }),
        failureMessage: "Document purge failed",
      }),
  },

  // @cleanup-twin reconcile-document-storage
  "reconcile-document-storage": {
    meta: {
      title: "Reconcile document storage",
      description:
        "Find orphaned and missing files in Supabase storage, and sweep orphaned public images",
      operatorDescription:
        "Finds stored files with no record and records with no file, and removes unused public images",
      category: "Reconciliation",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Compares Supabase Storage objects with document and image rows; vendor state.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-document-storage",
        run: async () => {
          const { reconcileDocumentStorage } =
            await import("@/scripts/cleanup/reconcile-document-storage");
          return reconcileDocumentStorage();
        },
        summarize: (r) => ({
          orphanedFilesFound: r.orphanedFilesFound,
          orphanedFilesDeleted: r.orphanedFilesDeleted,
          missingFilesFound: r.missingFilesFound,
          privateBucketsRefused: r.privateBucketsRefused.length,
          imageOrphansDeleted: r.imageBuckets.reduce(
            (n, b) => n + b.deleted,
            0,
          ),
          imageErasedOwnerDeleted: r.imageBuckets.reduce(
            (n, b) => n + b.erasedOwnerDeleted,
            0,
          ),
          imageBucketsRefused: r.imageBuckets.filter((b) => b.refused).length,
          imageUnparseableReferences: r.imageBuckets.reduce(
            (n, b) => n + b.unparseableReferences,
            0,
          ),
          stagedUploadsDeleted: r.uploadStaging.deleted,
        }),
        needsAttention: (r) => r.missingFilesFound > 0,
        // Private-bucket findings plus the objects the image and staging arms deleted.
        items: (r) => ({
          processed:
            r.orphanedFilesFound +
            r.missingFilesFound +
            r.imageBuckets.reduce((n, b) => n + b.deleted, 0) +
            r.uploadStaging.deleted,
        }),
        failureMessage: "Failed to reconcile document storage",
      }),
  },

  // @cleanup-twin reconcile-gateway-settlements
  "reconcile-gateway-settlements": {
    meta: {
      title: "Reconcile gateway settlements",
      description:
        "Post gateway fees and settlements from the Razorpay settlement report",
      operatorDescription:
        "Records gateway fees and settlements from the payment gateway's settlement report",
      category: "Reconciliation",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Reads Razorpay's settlement report; vendor state, no row marks the work.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-gateway-settlements",
        run: async (req, { startedAt }) => {
          const { runReconcileGatewaySettlements } =
            await import("@/jobs/reconcile/reconcile-gateway-settlements");
          // A manual caller may name one IST day (?date=YYYY-MM-DD) to read again, and go on
          // where its last run stopped with that run's `resume` (?skip=N or ?after=<settlement>).
          const date = parseDateParam(req);
          const from = parseResumeParam(req);
          return runReconcileGatewaySettlements(startedAt, undefined, {
            ...(date === undefined ? {} : { date }),
            ...(from === undefined ? {} : { from }),
          });
        },
        needsAttention: (r) =>
          r.byStatus.AMOUNT_MISMATCH +
            r.byStatus.FEE_MISMATCH +
            r.byStatus.UNMATCHED +
            r.rejectedRows +
            r.foreignLines +
            r.settlementsHeld +
            r.postedMismatches >
            0 ||
          r.daysBehind > 2 ||
          r.failedDays.length > 0 ||
          r.stoppedShort.some((s) => s.bound !== "deadline"),
        items: (r) => ({ processed: r.fetched }),
        failureMessage: "Failed to reconcile gateway settlements",
      }),
  },

  // @cleanup-twin reconcile-ledgers
  "reconcile-ledgers": {
    meta: {
      title: "Reconcile ledgers",
      description:
        "Compare ledger balances with cached balances and freeze drifted wallets",
      operatorDescription:
        "Checks that ledger totals match stored balances, and freezes any wallet that does not match",
      category: "Reconciliation",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Re-totals ledger aggregates against cached balances; no row marks the work.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-ledgers",
        run: async () => {
          const { runReconcileLedgers } =
            await import("@/scripts/reconcile/reconcile-ledgers");
          const { respondToLedgerDrift, reportWalletDriftFreeze } =
            await import("@/scripts/reconcile/ledger-drift-response");
          const { freezeDriftedWallets } =
            await import("@/lib/payments/wallet-freeze");
          // Freeze each page immediately; the report identity deduplicates its fatal alert.
          const frozenWallets: FrozenWallet[] = [];
          const walletFindings: Finding[] = [];
          let walletReportId: string | undefined;
          let report: ReconcileReport;
          try {
            report = await runReconcileLedgers({
              scope: "full",
              onWalletDrift: async (reportId, findings) => {
                walletReportId = reportId;
                walletFindings.push(...findings);
                await freezeDriftedWallets(
                  { id: reportId, findings },
                  frozenWallets,
                );
              },
            });
          } finally {
            if (walletReportId)
              await reportWalletDriftFreeze(
                walletReportId,
                walletFindings,
                frozenWallets,
              );
          }
          // A reused same-day verdict already raised its drift response.
          if (
            report.summary.status !== "RUNNING" &&
            !report.isBalanced &&
            !report.reused
          )
            await respondToLedgerDrift(report);
          return {
            success: true,
            runId: report.id,
            scope: report.scope,
            status:
              report.summary.status === "RUNNING"
                ? ("RUNNING" as const)
                : ("OK" as const),
            report,
            frozenWallets,
          };
        },
        summarize: (r) => ({
          runId: r.runId,
          status: r.status,
          ok: r.report.isBalanced,
          // Every finding the run raised, and the ones the checked-in baseline
          // does not excuse. A green night has a non-zero total and a zero
          // unbaselined count.
          discrepanciesCount: r.report.summary?.discrepanciesCount ?? 0,
          unbaselinedCount: r.report.summary?.unbaselinedCount ?? 0,
          frozenWallets: r.frozenWallets.length,
        }),
        needsAttention: (r) => r.status !== "RUNNING" && !r.report.isBalanced,
        items: (r) => ({
          processed: r.report.summary?.discrepanciesCount ?? 0,
          errors: r.report.summary?.unbaselinedCount ?? 0,
        }),
        failureMessage: "Failed to run ledger reconciliation",
      }),
  },

  // @cleanup-twin reconcile-occurrence-availability
  "reconcile-occurrence-availability": {
    meta: {
      title: "Reconcile occurrence availability",
      description: "Clear stale tentative flags and detect double bookings",
      operatorDescription:
        "Clears stale holds on time slots and looks for double bookings",
      category: "Reconciliation",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Its double-booking and drift findings are computed in code over every future booking.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-occurrence-availability",
        run: async () => {
          const { reconcileOccurrenceAvailability } =
            await import("@/scripts/appointments/reconcile-occurrence-availability");
          return reconcileOccurrenceAvailability();
        },
        summarize: (r) => ({
          tentativeFlagsCleared: r.tentativeFlagsCleared,
          doubleBookingsDetected: r.doubleBookingsDetected,
        }),
        needsAttention: (r) => r.doubleBookingsDetected > 0,
        items: (r) => ({
          processed: r.tentativeFlagsCleared + r.doubleBookingsDetected,
        }),
        failureMessage: "Failed to reconcile slot availability",
      }),
  },

  // @cleanup-twin reconcile-orphaned-confirmations
  "reconcile-orphaned-confirmations": {
    meta: {
      title: "Reconcile orphaned confirmations",
      description: "Re-drive captured payments whose confirmation never landed",
      operatorDescription:
        "Confirms bookings for payments that were captured but never confirmed",
      category: "Payments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasOrphanedConfirmationWork } =
          await import("@/scripts/payments/reconcile-orphaned-confirmations");
        return hasOrphanedConfirmationWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-orphaned-confirmations",
        run: async (req) => {
          const { reconcileOrphanedConfirmations } =
            await import("@/scripts/payments/reconcile-orphaned-confirmations");
          const limit = parseLimitParam(req);
          return reconcileOrphanedConfirmations(
            limit === undefined ? {} : { limit },
          );
        },
        summarize: (r) => ({
          scanned: r.scanned,
          confirmed: r.confirmed,
          stillBlocked: r.stillBlocked,
        }),
        status: (r) => statusFor(r),
        failureMessage: "Failed to reconcile orphaned confirmations",
      }),
  },

  // @cleanup-twin reconcile-orphaned-payments
  "reconcile-orphaned-payments": {
    meta: {
      title: "Fix payments with no booking",
      description: "Refund or escrow succeeded payments with no booking",
      operatorDescription:
        "Refunds successful payments that have no booking, or lists the old ones for a person",
      category: "Payments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasOrphanedPaymentWork } =
          await import("@/scripts/payments/reconcile-orphaned-confirmations");
        return hasOrphanedPaymentWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-orphaned-payments",
        run: async (req) => {
          const { reconcileOrphanedPayments } =
            await import("@/scripts/payments/reconcile-orphaned-confirmations");
          const limit = parseLimitParam(req);
          return reconcileOrphanedPayments(
            limit === undefined ? {} : { limit },
          );
        },
        summarize: (r) => ({
          scanned: r.scanned,
          refunded: r.refunded,
          escrowed: r.escrowed,
          nonGatewaySkipped: r.nonGatewaySkipped,
          topupSkipped: r.topupSkipped,
          stillFailing: r.stillFailing,
        }),
        status: (r) => statusFor(r, r.escrowed > 0 || r.stillFailing > 0),
        failureMessage: "Failed to reconcile orphaned payments",
      }),
  },

  // @cleanup-twin reconcile-orphaned-recordings
  "reconcile-orphaned-recordings": {
    meta: {
      title: "Recover missing recordings",
      description: "Queue recovery of missing recording webhook deliveries",
      operatorDescription:
        "Recovers session recordings whose completion notice was missed",
      category: "Recordings",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Lists recordings at Stream to recover missed webhooks; vendor state.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-orphaned-recordings",
        run: async () => {
          const { dispatchBackgroundJob } =
            await import("@/lib/cron/dispatch-background");
          return dispatchBackgroundJob("reconcile-orphaned-recordings");
        },
        status: () => 202,
        failureMessage: "Stream lifecycle dispatch failed",
      }),
  },

  // @cleanup-twin reconcile-org-invoice-payments
  "reconcile-org-invoice-payments": {
    meta: {
      title: "Recover invoice payments",
      description: "Recover captured invoice orders after missed webhooks",
      operatorDescription:
        "Marks organisation invoices as paid when the payment was captured but its confirmation never arrived",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due six times a day; a probe would save at most 180 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-org-invoice-payments",
        run: async (req, { startedAt }) => {
          const { reconcileOrgInvoicePayments } =
            await import("@/lib/payments/billing/reconcile-invoice-payments");
          return reconcileOrgInvoicePayments({
            limit: parseLimitParamOrDefault(req, 5),
            startedAt,
          });
        },
        needsAttention: (r) => r.unapplied > 0,
        failureMessage: "Failed to reconcile invoice payments",
      }),
  },

  // @cleanup-twin reconcile-payment-status
  "reconcile-payment-status": {
    meta: {
      title: "Reconcile payment status",
      description:
        "Query Razorpay for the actual status of stale pending payments and of orders closed in the last 72 hours",
      operatorDescription:
        "Asks the payment gateway for the real status of payments still pending and of recently closed orders",
      category: "Payments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasPaymentStatusReconcileWork } =
          await import("@/scripts/payments/reconcile-payment-status");
        return hasPaymentStatusReconcileWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-payment-status",
        run: async (req) => {
          const { reconcilePaymentStatus } =
            await import("@/scripts/payments/reconcile-payment-status");
          return reconcilePaymentStatus({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          totalProcessed: r.totalProcessed,
          reconciledCount: r.reconciledCount,
          succeededCount: r.succeededCount,
          failedCount: r.failedCount,
          unresolvableCount: r.unresolvableCount,
          retiredCount: r.retiredCount,
          closedOrdersRead: r.closedOrdersRead,
          lateCaptures: r.lateCaptures,
          capturedOutsideWindow: r.capturedOutsideWindow,
          heldForRefund: r.heldForRefund,
          handRefunded: r.handRefunded,
          newFailures: r.newFailures,
          repeatFailures: r.repeatFailures,
          heldFailures: r.heldFailures,
          errors: r.errors.slice(0, 5),
        }),
        needsAttention: (r) =>
          r.succeededCount > 0 ||
          r.unresolvableCount > 0 ||
          r.retiredCount > 0 ||
          r.lateCaptures.length > 0 ||
          r.capturedOutsideWindow.length > 0 ||
          r.heldForRefund.length > 0 ||
          r.handRefunded.length > 0,
        failureMessage: "Failed to reconcile payment status",
      }),
  },

  // @cleanup-twin reconcile-payout-status
  "reconcile-payout-status": {
    meta: {
      title: "Reconcile payout status",
      description: "Sync pending and processing payout status with RazorpayX",
      operatorDescription:
        "Updates pending and processing payouts from the payment gateway",
      category: "Payouts",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasPayoutStatusReconcileWork } =
          await import("@/scripts/payouts/reconcile-payout-status");
        return hasPayoutStatusReconcileWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-payout-status",
        run: async (req, { startedAt }) => {
          const { reconcilePayoutStatus } =
            await import("@/scripts/payouts/reconcile-payout-status");
          return reconcilePayoutStatus({
            limit: parseLimitParamOrDefault(req, MAX_PAYOUT_STATUS_POLLS),
            startedAt,
          });
        },
        summarize: (r) => ({
          totalProcessed: r.totalProcessed,
          reconciledCount: r.reconciledCount,
          completedCount: r.completedCount,
          failedCount: r.failedCount,
          discrepanciesCount: r.discrepancies.length,
        }),
        needsAttention: (r) => r.discrepancies.length > 0,
        failureMessage: "Failed to reconcile payout status",
      }),
  },

  // @cleanup-twin reconcile-refunds
  "reconcile-refunds": {
    meta: {
      title: "Reconcile pending refunds",
      description:
        "Sync pending refund status with Razorpay, resend refunds it never received and import ones the database does not hold",
      operatorDescription:
        "Updates pending refunds from the payment gateway, sends again a refund the gateway never received and imports refunds made at the gateway",
      category: "Refunds",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Lists Razorpay's refunds to find ones with no row here; vendor state, no row marks the work.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-pending-refunds",
        run: async (req) => {
          const { reconcilePendingRefunds } =
            await import("@/scripts/refunds/reconcile-pending-refunds");
          return reconcilePendingRefunds({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          totalProcessed: r.totalProcessed,
          reconciledCount: r.reconciledCount,
          failedCount: r.failedCount,
          skippedCount: r.skippedCount,
          resentCount: r.resentCount,
          unknownAtGateway: r.unknownAtGateway,
          redrivenCount: r.redrivenCount,
          redriveFailedCount: r.redriveFailedCount,
          redriveDeadLettered: r.redriveDeadLettered,
          discovery: r.discovery,
          errors: r.errors.slice(0, 5),
        }),
        failureMessage: "Failed to reconcile refunds",
      }),
  },

  // @cleanup-twin reconcile-sessions
  "reconcile-sessions": {
    meta: {
      title: "Reconcile ended sessions",
      description: "Recover overdue meeting end and presence state",
      operatorDescription:
        "Records the end of video meetings still marked open more than an hour after their session ended, unless people are still in the call",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasOrphanedSessionWork } =
          await import("@/lib/meetings/reconcile-orphaned-sessions");
        return hasOrphanedSessionWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-orphaned-sessions",
        run: async (req) => {
          const { reconcileOrphanedSessions } =
            await import("@/lib/meetings/reconcile-orphaned-sessions");
          return reconcileOrphanedSessions({ limit: parseLimitParam(req) });
        },
        unauthorizedMessage:
          "Please provide a valid authorization header with the CRON_SECRET",
        failureMessage: "Reconciliation job failed",
      }),
  },

  // @cleanup-twin release-earnings
  "release-earnings": {
    meta: {
      title: "Release earnings",
      description: "Move held earnings to ready after the hold period",
      operatorDescription:
        "Makes held earnings available for payout after the hold period",
      category: "Earnings",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasReleasableEarningsWork } =
          await import("@/scripts/earnings/release-earnings");
        return hasReleasableEarningsWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "release-earnings",
        run: async (req) => {
          const { releaseEarningsFromHold } =
            await import("@/scripts/earnings/release-earnings");
          return releaseEarningsFromHold({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          releasedCount: r.releasedCount,
          organizationEarningsReleased: r.organizationEarningsReleased,
          errorCount: r.errorCount,
        }),
        items: (r) => ({
          processed: r.releasedCount + r.organizationEarningsReleased,
        }),
        failureMessage: "Failed to release earnings",
      }),
  },

  // @cleanup-twin reschedule-proposals
  "reschedule-proposals": {
    meta: {
      title: "Expire reschedule proposals",
      description:
        "Lapse reschedule proposals nobody answered and restore the original time",
      operatorDescription:
        "Lapses reschedule proposals nobody answered and keeps the original time",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasRescheduleProposalWork } =
          await import("@/scripts/appointments/expire-reschedule-proposals");
        return hasRescheduleProposalWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "expire-reschedule-proposals",
        run: async (req) => {
          const { expireRescheduleProposals } =
            await import("@/scripts/appointments/expire-reschedule-proposals");
          return expireRescheduleProposals({
            maxPerRun: parseLimitParamOrDefault(req, MAX_RESCHEDULE_PROPOSALS),
          });
        },
        summarize: (r) => ({
          proposalsExpired: r.proposalsExpired,
          proposalsExpiredUnrestored: r.proposalsExpiredUnrestored,
          hasMore: r.hasMore,
        }),
        items: (r) => ({ processed: r.proposalsExpired }),
        failureMessage: "Failed to expire reschedule proposals",
      }),
  },

  // @cleanup-twin retry-auto-refunds
  "retry-auto-refunds": {
    meta: {
      title: "Retry owed refunds",
      description:
        "Re-drive auto-refunds the capture webhook could not complete",
      operatorDescription:
        "Retries automatic refunds that did not go through the first time",
      category: "Refunds",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAutoRefundRetryWork } =
          await import("@/scripts/payments/retry-auto-refunds");
        return hasAutoRefundRetryWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "retry-auto-refunds",
        run: async (req) => {
          const { retryAutoRefunds } =
            await import("@/scripts/payments/retry-auto-refunds");
          return retryAutoRefunds({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          refunded: r.refunded,
          settled: r.settled,
          // Owed attempts that failed this run count too, so a gateway outage reads as partial.
          failed: r.failed + r.owed.failed,
          stuck: r.stuck,
          errors: r.errors,
          owed: r.owed,
          newFailures: r.newFailures,
          repeatFailures: r.repeatFailures,
          heldFailures: r.heldFailures,
          hasMore: r.hasMore,
        }),
        // A failed owed attempt answers 207 too; the summary's `failed` keeps it partial, not attention.
        needsAttention: (r) =>
          r.stuck.length > 0 || r.owed.stuck.length > 0 || r.owed.failed > 0,
        failureMessage: "Failed to retry auto-refunds",
      }),
  },

  // @cleanup-twin reconcile-standalone-purchases
  "reconcile-standalone-purchases": {
    meta: {
      title: "Recover standalone purchases",
      description:
        "Settle digital product purchases whose capture never arrived; fail empty orders after 24 hours",
      operatorDescription:
        "Completes digital product purchases whose payment confirmation never arrived, and fails unpaid orders after 24 hours",
      category: "Payments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasStandalonePurchaseWork } =
          await import("@/scripts/payments/reconcile-standalone-purchases");
        return hasStandalonePurchaseWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-standalone-purchases",
        run: async (req) => {
          const { reconcileStandalonePurchases } =
            await import("@/scripts/payments/reconcile-standalone-purchases");
          return reconcileStandalonePurchases({
            limit: parseLimitParamOrDefault(
              req,
              MAX_STANDALONE_PURCHASE_CHECKS,
            ),
          });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          recovered: r.recovered,
          expired: r.expired,
          receipts: r.receipts,
          errors: r.errors,
        }),
        items: (r) => ({ processed: r.scanned, errors: r.errors }),
        failureMessage: "Failed to reconcile standalone purchases",
      }),
  },

  // @cleanup-twin reconcile-digital-product-storage
  "reconcile-digital-product-storage": {
    meta: {
      title: "Digital product storage",
      description:
        "Delete superseded, rejected and abandoned product files and bucket objects no row names",
      operatorDescription:
        "Deletes replaced, rejected and abandoned product files, and stored files no product uses",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Compares R2 product-bucket objects with product file rows; vendor state.",
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-digital-product-storage",
        run: async (req) => {
          const { reconcileDigitalProductStorage } =
            await import("@/lib/digital-products/storage-sweep");
          return reconcileDigitalProductStorage({
            limit: parseLimitParamOrDefault(
              req,
              MAX_DIGITAL_PRODUCT_STORAGE_ROWS,
            ),
          });
        },
        status: (r) => statusFor(r),
        items: (r) => ({
          processed: r.supersededPurged + r.uploadsCleared + r.orphansDeleted,
          errors: r.failed,
        }),
        failureMessage: "Failed to reconcile digital product storage",
      }),
  },

  // @cleanup-twin remind-product-reviews
  "remind-product-reviews": {
    meta: {
      title: "Product review reminders",
      description:
        "Tell each buyer once that they can rate a product they opened 5 to 30 days ago and have not reviewed",
      operatorDescription:
        "Invites each buyer once to rate a product they opened 5 to 30 days ago",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Hourly and bounded; its one read of due purchases is the probe.",
    },
    build: () =>
      cleanupRoute({
        job: "remind-product-reviews",
        run: async (req) => {
          const { remindProductReviews, REVIEW_REMINDER_BATCH } =
            await import("@/lib/digital-products/review-reminders");
          return remindProductReviews({
            limit: parseLimitParamOrDefault(req, REVIEW_REMINDER_BATCH),
          });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          reminded: r.reminded,
          failed: r.failed,
          expired: r.expired,
          expiredHasMore: r.expiredHasMore,
          hasMore: r.hasMore,
        }),
        // A purchase that aged out unreminded is a lost reminder, flagged once per run.
        needsAttention: reminderRunNeedsAttention,
        items: (r) => ({ processed: r.reminded, errors: r.failed }),
        failureMessage: "Failed to send product review reminders",
      }),
  },

  // @cleanup-twin learner-follow-ups
  "learner-follow-ups": {
    meta: {
      title: "Learner follow-ups",
      description:
        "Ask each learner once for a review after their last session, and tell them once, a week before, that a mentorship ends",
      operatorDescription:
        "Asks each learner once for a review after a booking, and tells them once that a mentorship ends in a week",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Hourly and bounded; its two first reads are the probe.",
    },
    build: () =>
      cleanupRoute({
        job: "learner-follow-ups",
        run: async () => {
          const { sendLearnerFollowUps } =
            await import("@/lib/booking/learner-follow-ups");
          return sendLearnerFollowUps();
        },
        summarize: (r) => ({
          reviewsAsked: r.reviewsAsked,
          endingsTold: r.endingsTold,
          failed: r.failed,
          hasMore: r.hasMore,
        }),
        items: (r) => ({
          processed: r.reviewsAsked + r.endingsTold,
          errors: r.failed,
        }),
        failureMessage: "Failed to send learner follow-ups",
      }),
  },

  // @cleanup-twin drain-email-outbox
  "drain-email-outbox": {
    meta: {
      title: "Retry failed emails",
      description:
        "Resend emails whose delivery failed and send queued newsletter campaigns",
      operatorDescription:
        "Retries emails that failed to send and sends newsletter campaigns",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasEmailRetryWork } =
          await import("@/jobs/email/retry-failed-emails");
        return hasEmailRetryWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "drain-email-outbox",
        run: async (req) => {
          const { retryFailedEmails } =
            await import("@/jobs/email/retry-failed-emails");
          return retryFailedEmails({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          sent: r.sent,
          retried: r.retried,
          deadLettered: r.deadLettered,
          batchesScanned: r.batchesScanned,
          batchesSent: r.batchesSent,
          batchesRetried: r.batchesRetried,
          batchesDeadLettered: r.batchesDeadLettered,
          campaignsSent: r.campaigns.sent,
          campaignsSkipped: r.campaigns.skipped,
          campaignsFinished: r.campaigns.finished,
          errors: r.errors.length,
        }),
        status: (r) => (r.errors.length > 0 ? 500 : 200),
        unauthorizedMessage: "Provide a valid Bearer CRON_SECRET",
        failureMessage: "Email relay tick failed",
      }),
  },

  // @cleanup-twin drain-vendor-revocations
  "drain-vendor-revocations": {
    meta: {
      title: "Retry chat moderation",
      description: "Re-apply chat moderation writes that failed at Stream",
      operatorDescription:
        "Retries chat moderation actions that did not reach the chat service",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasModerationRetryWork } =
          await import("@/scripts/cleanup/retry-moderation-enforcement");
        return hasModerationRetryWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "drain-vendor-revocations",
        run: async () => {
          const { retryModerationEnforcement } =
            await import("@/scripts/cleanup/retry-moderation-enforcement");
          return retryModerationEnforcement();
        },
        summarize: (r) => ({
          scanned: r.scanned,
          recovered: r.recovered,
          collaboratorRecovered: r.collaboratorRecovered,
          erasureRevocationsRecovered: r.erasureRevocationsRecovered,
          accessRevocationsRecovered: r.accessRevocationsRecovered,
          stillFailing: r.stillFailing,
          gaveUp: r.gaveUp,
          streamUnconfigured: r.streamUnconfigured,
        }),
        status: (r) =>
          r.stillFailing > 0 || r.gaveUp > 0 || r.streamUnconfigured > 0
            ? 207
            : 200,
        failureMessage: "Failed to retry moderation enforcement",
      }),
  },

  // @cleanup-twin reconcile-chat-channels
  "reconcile-chat-channels": {
    meta: {
      title: "Reconcile chat channels",
      description:
        "Fold chat dirty marks, then align due Stream channels with the database",
      operatorDescription:
        "Keeps every chat in line with bookings, teams and organisations, and takes learners whose seat ended out of open event rooms",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasChatChannelWork } =
          await import("@/lib/stream/chat-channel/reconcile");
        return hasChatChannelWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "reconcile-chat-channels",
        run: async (req, { startedAt }) => {
          const { reconcileChatChannels, DEFAULT_CHAT_CHANNELS_PER_RUN } =
            await import("@/lib/stream/chat-channel/reconcile");
          return reconcileChatChannels({
            limit: parseLimitParamOrDefault(req, DEFAULT_CHAT_CHANNELS_PER_RUN),
            startedAt,
          });
        },
        summarize: (r) => ({
          marksFolded: r.marksFolded,
          rowsCreated: r.rowsCreated,
          rowsReconciled: r.rowsReconciled,
          rowsFailed: r.rowsFailed,
          rowsBraked: r.rowsBraked,
          membersAdded: r.membersAdded,
          membersRemoved: r.membersRemoved,
          channelsFrozen: r.channelsFrozen,
          channelsUnfrozen: r.channelsUnfrozen,
          channelsPurged: r.channelsPurged,
          purgesPending: r.purgesPending,
          roomMembersOwed: r.roomMembersOwed,
          roomsFailed: r.roomsFailed,
          stopped: r.stopped ?? null,
        }),
        status: (r) => (r.success ? 200 : 207),
        items: (r) => ({
          processed: r.rowsReconciled,
          errors: r.rowsFailed + r.roomsFailed,
        }),
        failureMessage: "Failed to reconcile chat channels",
      }),
  },

  // @cleanup-twin sentry-ingest-canary
  "sentry-ingest-canary": {
    meta: {
      title: "Sentry ingest canary",
      description:
        "Read Sentry's error outcomes for the last day and alert by email and Better Stack on rejections",
      operatorDescription:
        "Checks that error reports are being accepted, and alerts the team when they are rejected",
      category: "Alerts",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "A time-based check of Sentry's ingest outcomes; no queue to probe.",
    },
    build: () =>
      cleanupRoute({
        job: "sentry-ingest-canary",
        run: async () => {
          const token = process.env.SENTRY_STATS_TOKEN;
          if (!token) {
            const skipped: ConfigSkip = "SENTRY_STATS_TOKEN not configured";
            reportConfigSkip("sentry-ingest-canary", skipped);
            return { healthy: true, skipped };
          }
          const { withCronLock } = await import("@/lib/cron/with-cron-lock");
          const { checkSentryIngest, describeIngest, isIngestHealthy } =
            await import("@/lib/observability/ingest-canary");
          const { sendSentryIngestAlert } =
            await import("@/lib/observability/ingest-alert");
          const { checkSentryQuota } =
            await import("@/lib/observability/quota-alert");
          const { pingBetterStackHeartbeat } =
            await import("@/lib/observability/heartbeat");
          // Fail-open: a read-only vendor probe whose repeat costs one stats read.
          return withCronLock(
            "sentry-ingest-canary",
            { failMode: "open" },
            async () => {
              const check = await checkSentryIngest(token);
              const healthy = isIngestHealthy(check);
              // An unreadable verdict sends no ping, so the heartbeat's grace window pages it.
              const [alerted, heartbeat] = await Promise.all([
                healthy ? false : sendSentryIngestAlert(check),
                check.verdict === "stats-unreadable"
                  ? null
                  : pingBetterStackHeartbeat(
                      process.env.BETTERSTACK_CANARY_HEARTBEAT_URL,
                      healthy,
                    ),
              ]);
              // After the page: the 70% warning must not spend the ceiling ahead of it.
              const quota = await checkSentryQuota();
              return {
                healthy,
                verdict: check.verdict,
                accepted: check.accepted,
                rejections: check.rejections,
                alerted,
                heartbeat,
                detail: describeIngest(check),
                quota,
              };
            },
          );
        },
        // An unhealthy verdict is a finding with its own email; the run still counts as ran.
        needsAttention: (result) => !result.healthy,
        items: () => ({ processed: 1 }),
        failureMessage:
          "The Sentry ingest canary route failed to run. This is a fault in the canary, not a verdict about Sentry.",
      }),
  },

  // @cleanup-twin settle-cancelled-sessions
  "settle-cancelled-sessions": {
    meta: {
      title: "Settle cancelled sessions",
      description: "Refund cancelled class sessions not made up within 14 days",
      operatorDescription:
        "Refunds cancelled class sessions that were not made up within 14 days",
      category: "Refunds",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasSettleCancelledSessionsWork } =
          await import("@/scripts/appointments/settle-cancelled-sessions");
        return hasSettleCancelledSessionsWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "settle-cancelled-sessions",
        run: async (req) => {
          const { settleCancelledSessions } =
            await import("@/scripts/appointments/settle-cancelled-sessions");
          return settleCancelledSessions({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          plansScanned: r.plansScanned,
          plansWaiting: r.plansWaiting,
          stamped: r.stamped,
          refunded: r.refunded,
          errors: r.errors,
          hasMore: r.hasMore,
          checkpoint: r.checkpoint,
        }),
        failureMessage: "Failed to settle cancelled class sessions",
      }),
  },

  // @cleanup-twin maintenance-booking-remediation
  "maintenance-booking-remediation": {
    meta: {
      title: "Maintenance booking remediation",
      description:
        "Process one explicitly confirmed booking cancellation; held until maintenance ends",
      operatorDescription:
        "Cancels the bookings an admin confirmed for a maintenance window, one per run, with their refunds and notices, once maintenance is off",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasMaintenanceRemediationWork } =
          await import("@/lib/maintenance-remediation");
        return hasMaintenanceRemediationWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "maintenance-booking-remediation",
        run: async () => {
          const { runMaintenanceRemediationSlice } =
            await import("@/lib/maintenance-remediation");
          return runMaintenanceRemediationSlice();
        },
        summarize: (r) => ({ processed: r.processed }),
        failureMessage: "Failed to process confirmed maintenance cancellations",
      }),
  },

  // @cleanup-twin settle-platform-incidents
  "settle-platform-incidents": {
    meta: {
      title: "Settle platform incidents",
      description:
        "Void and refund the sessions of a declared platform incident",
      operatorDescription:
        "Voids and refunds the sessions affected by a declared platform incident",
      category: "Refunds",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasPlatformIncidentWork } =
          await import("@/scripts/appointments/settle-platform-incidents");
        return hasPlatformIncidentWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "settle-platform-incidents",
        run: async (req, { startedAt }) => {
          const { settlePlatformIncidents } =
            await import("@/scripts/appointments/settle-platform-incidents");
          return settlePlatformIncidents({
            limit: parseLimitParam(req),
            startedAt,
          });
        },
        summarize: (r) => ({
          incidents: r.incidents,
          voided: r.voided,
          remediesCreated: r.remediesCreated,
          remediesDone: r.remediesDone,
          deadLettered: r.deadLettered,
          digests: r.digests,
          settled: r.settled,
          errors: r.errors,
        }),
        items: (r) => ({ processed: r.incidents }),
        failureMessage: "Failed to settle declared platform incidents",
      }),
  },

  // @cleanup-twin settle-invoice-accruals
  "settle-invoice-accruals": {
    meta: {
      title: "Settle invoice accruals",
      description: "Roll the month's organisation accruals into invoices",
      operatorDescription:
        "Rolls each organisation's charges for the month into an invoice",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due only on the 1st of the month; a probe would save at most 16 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "settle-invoice-accruals",
        run: async (req) => {
          const { runSettleInvoiceAccruals } =
            await import("@/jobs/billing/settle-invoice-accruals");
          return runSettleInvoiceAccruals({
            limit: parseLimitParamOrDefault(req, MAX_ACCRUAL_ROLLUPS),
            windowStart: parseWindowStartParam(req),
          });
        },
        summarize: (r) => ({
          orgsProcessed: r.orgsProcessed,
          invoicesCreated: r.invoicesCreated,
          failed: r.failed,
          remaining: r.remaining,
        }),
        status: (r) => statusFor({}, r.failed > 0),
        items: (r) => ({ processed: r.orgsProcessed }),
        failureMessage: "Failed to settle invoice accruals",
      }),
  },

  // @cleanup-twin stream-control-plane-drift
  "stream-control-plane-drift": {
    meta: {
      title: "Video and chat setup check",
      description:
        "Check Stream app settings against the expected configuration",
      operatorDescription:
        "Checks that the video and chat service is set up as expected",
      category: "Alerts",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Compares Stream app settings with the expected configuration; vendor state.",
    },
    build: () =>
      cleanupRoute({
        job: "stream-control-plane-drift",
        run: async () => {
          const { withCronLock } = await import("@/lib/cron/with-cron-lock");
          const { detectStreamControlPlaneDrift } =
            await import("@/lib/stream/control-plane-drift");
          // Fail-open: the detector only reads Stream settings.
          return withCronLock(
            "stream-control-plane-drift",
            { failMode: "open" },
            () => detectStreamControlPlaneDrift(),
          );
        },
        summarize: (r) => ({
          drifted: r.drifted,
          findings: r.findings.length,
          plannedRemovals: r.plannedRemovals.length,
          unverified: r.unverified.length,
        }),
        // Drift is already reported once to Sentry by the detector; 207 only marks the run.
        needsAttention: (r) => r.drifted,
        items: (r) => ({ processed: r.findings.length }),
        failureMessage: "Failed to check the Stream control plane for drift",
      }),
  },

  // @cleanup-twin stream-sync
  "stream-sync": {
    meta: {
      title: "Video and chat accounts check",
      description:
        "Queue a comparison of Stream principals against database ownership",
      operatorDescription:
        "Deletes chat accounts that have no matching user or belong to an erased user, and removes contact details from the rest",
      category: "Messaging",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Compares Stream principals with database ownership; vendor state.",
    },
    build: () =>
      cleanupRoute({
        job: "stream-sync",
        run: async (req) => {
          const { dispatchBackgroundJob } =
            await import("@/lib/cron/dispatch-background");
          return dispatchBackgroundJob("stream-sync", {
            dryRun: req.nextUrl.searchParams.get("dry-run") === "true",
          });
        },
        status: () => 202,
        failureMessage: "Stream lifecycle dispatch failed",
      }),
  },

  // @cleanup-twin support-sla-sweep
  "support-sla-sweep": {
    meta: {
      title: "Support deadline notices",
      description: "Stage support SLA and dispute deadline notices",
      operatorDescription:
        "Sends notices when a support case or a dispute is close to its deadline",
      category: "Support",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasSupportSlaSweepWork } =
          await import("@/lib/support/sla-sweep");
        return hasSupportSlaSweepWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "support-sla-sweep",
        run: async (req, { startedAt }) => {
          const { runSupportSlaSweep } =
            await import("@/lib/support/sla-sweep");
          return runSupportSlaSweep({ limit: parseLimitParam(req), startedAt });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          slaNoticesStaged: r.slaNoticesStaged,
          orgEscalationEmailsSent: r.orgEscalationEmailsSent,
          autoClosedCount: r.autoClosedCount,
          autoCloseHeldOpen: r.autoCloseHeldOpen,
          autoCloseHolds: r.autoCloseHolds,
          autoCloseHasMore: r.autoCloseHasMore,
          incidentsCascaded: r.incidentsCascaded,
          incidentsHeldOpen: r.incidentsHeldOpen,
          evidenceCasesPurged: r.evidenceCasesPurged,
          evidenceFilesDeleted: r.evidenceFilesDeleted,
          chatAccessEnded: r.chatAccessEnded,
          chatInterventionsJoined: r.chatInterventionsJoined,
          chatInterventionsLeft: r.chatInterventionsLeft,
          chatBoundariesSynced: r.chatBoundariesSynced,
          chatReviewNotices: r.chatReviewNotices,
          conductRemovalsLapsed: r.conductRemovalsLapsed,
          disputeNoticesStaged: r.disputeNoticesStaged,
          errors: r.errors.length,
        }),
        status: (r) => statusFor(r, r.errors.length > 0),
        failureMessage: "Failed to run support SLA sweep",
      }),
  },

  // @cleanup-twin sweep-abandoned-overage-charges
  "sweep-abandoned-overage-charges": {
    meta: {
      title: "Abandoned overage charges",
      description: "Write off member overage charges nobody paid",
      operatorDescription: "Writes off member overage charges nobody paid",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasAbandonedOverageWork } =
          await import("@/scripts/cleanup/sweep-abandoned-overage-charges");
        return hasAbandonedOverageWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "sweep-abandoned-overage-charges",
        run: async (req) => {
          const { sweepAbandonedOverageCharges } =
            await import("@/scripts/cleanup/sweep-abandoned-overage-charges");
          return sweepAbandonedOverageCharges({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          writtenOff: r.writtenOff,
          failed: r.failed,
        }),
        failureMessage: "Failed to sweep abandoned overage charges",
      }),
  },

  // @cleanup-twin sweep-orphaned-topup-captures
  "sweep-orphaned-topup-captures": {
    meta: {
      title: "Orphaned top-up captures",
      description:
        "Credit wallet top-ups whose capture never reached the wallet, only as Razorpay recorded it",
      operatorDescription:
        "Credits wallet top-ups that were paid but never reached the wallet, only when the payment gateway's record matches the top-up",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasOrphanedTopupCaptureWork } =
          await import("@/scripts/cleanup/sweep-orphaned-topup-captures");
        return hasOrphanedTopupCaptureWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "sweep-orphaned-topup-captures",
        run: async (req, { startedAt }) => {
          const { sweepOrphanedTopupCaptures } =
            await import("@/scripts/cleanup/sweep-orphaned-topup-captures");
          return sweepOrphanedTopupCaptures({
            limit: parseLimitParam(req),
            startedAt,
          });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          recredited: r.recredited,
          refundedToCard: r.refundedToCard,
          stillFailing: r.stillFailing,
          mismatched: r.mismatched,
          closed: r.closed,
          cursorFailures: r.cursorFailures,
        }),
        status: (r) =>
          r.stillFailing > 0 || r.mismatched > 0 || r.cursorFailures > 0
            ? 207
            : 200,
        failureMessage: "Failed to sweep captured top-ups",
      }),
  },

  // @cleanup-twin sweep-stuck-webhook-events
  "sweep-stuck-webhook-events": {
    meta: {
      title: "Stuck webhook events",
      description:
        "Re-drive inbound webhook events left unprocessed or transiently failed",
      operatorDescription:
        "Retries incoming webhook events that were not processed",
      category: "Payments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasStuckWebhookEventWork } =
          await import("@/scripts/cleanup/sweep-stuck-webhook-events");
        return hasStuckWebhookEventWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "sweep-stuck-webhook-events",
        run: async (req) => {
          const { sweepStuckWebhookEvents } =
            await import("@/scripts/cleanup/sweep-stuck-webhook-events");
          return sweepStuckWebhookEvents({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          redriven: r.redriven,
          recovered: r.recovered,
          stillFailing: r.stillFailing,
          newFailures: r.newFailures,
          repeatFailures: r.repeatFailures,
        }),
        status: (r) => (r.stillFailing > 0 ? 207 : 200),
        failureMessage: "Failed to sweep stuck webhook events",
      }),
  },

  // @cleanup-twin sweep-verification
  "sweep-verification": {
    meta: {
      title: "Verification housekeeping",
      description:
        "Remove unlinked verification uploads and decided verifications' documents and declined blog submissions after 180 days, and expire stale verification state",
      operatorDescription:
        "Deletes unused uploads, old verification documents and declined blog submissions, and expires stale verification requests",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun: "Due once a day; a probe would save at most 30 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "sweep-verification",
        run: async () => {
          const { sweepVerification } =
            await import("@/scripts/cleanup/sweep-verification");
          return sweepVerification();
        },
        summarize: (r) => ({
          unlinkedDeleted: r.unlinkedDeleted,
          decidedDeleted: r.decidedDeleted,
          blogDeleted: r.blogDeleted,
          objectsNotDeleted: r.objectsNotDeleted,
          remindersSent: r.remindersSent,
          staleClosed: r.staleClosed,
          errors: r.errors.length,
        }),
        status: (r) => statusFor(r, r.errors.length > 0),
        items: (r) => ({
          processed:
            r.unlinkedDeleted +
            r.decidedDeleted +
            r.blogDeleted +
            r.remindersSent +
            r.staleClosed,
        }),
        failureMessage: "Failed to sweep verification",
      }),
  },

  // @cleanup-twin sync-payment-earnings
  "sync-payment-earnings": {
    meta: {
      title: "Sync payment earnings",
      description: "Create missing earnings records for succeeded payments",
      operatorDescription:
        "Creates earnings records that are missing for successful payments",
      category: "Earnings",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasPaymentEarningsSyncWork } =
          await import("@/scripts/earnings/sync-payment-earnings");
        return hasPaymentEarningsSyncWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "sync-payment-earnings",
        run: async (req) => {
          const { syncPaymentEarnings } =
            await import("@/scripts/earnings/sync-payment-earnings");
          return syncPaymentEarnings({ limit: parseLimitParam(req) });
        },
        summarize: (r) => ({
          totalProcessed: r.totalProcessed,
          createdCount: r.createdCount,
          skippedCount: r.skippedCount,
          errorCount: r.errorCount,
        }),
        failureMessage: "Failed to sync payment earnings",
      }),
  },

  // @cleanup-twin timeout-member-overages
  "timeout-member-overages": {
    meta: {
      title: "Time out member overages",
      description: "Fail member overage charges past their payment window",
      operatorDescription:
        "Fails member overage charges that were not paid in time",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due three times a day in its window; a probe would save at most 90 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "timeout-member-overages",
        run: async (req) => {
          const { runTimeoutMemberOverages } =
            await import("@/jobs/billing/timeout-member-overages");
          return runTimeoutMemberOverages({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
            windowStart: parseWindowStartParam(req),
          });
        },
        failureMessage: "Failed to time out member overages",
      }),
  },

  // @cleanup-twin tds-return-draft
  "tds-return-draft": {
    meta: {
      title: "TDS return draft",
      description: "Export the quarterly 26Q TDS return draft",
      operatorDescription: "Exports the quarterly TDS return draft (Form 26Q)",
      category: "Compliance",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "A quarterly statutory export in its calendar window; the period is the work.",
    },
    build: () =>
      cleanupRoute({
        job: "tds-26q-draft-export",
        run: async (req) => {
          const { runTdsReturnDraftExport } =
            await import("@/jobs/compliance/tds-26q-draft-export");
          return runTdsReturnDraftExport(parseTdsReturnParams(req));
        },
        summarize: (r) => ({
          financialYear: r.financialYear,
          quarter: r.quarter,
          deducteeCount: r.deducteeCount,
          alreadyReported: r.alreadyReported,
          warnings: r.warnings.length,
          storagePath: r.storagePath,
        }),
        status: () => 200,
        items: (r) => ({ processed: r.deducteeCount }),
        failureMessage: "Failed to export the TDS return draft",
      }),
  },

  // @cleanup-twin tentative-occurrences
  "tentative-occurrences": {
    meta: {
      title: "Release tentative slots",
      description: "Release slots held for abandoned booking flows",
      operatorDescription:
        "Releases time slots held by booking attempts that were abandoned",
      category: "Appointments",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasTentativeOccurrenceWork } =
          await import("@/scripts/appointments/cleanup-tentative-occurrences");
        return hasTentativeOccurrenceWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "cleanup-tentative-occurrences",
        run: async (req) => {
          const { cleanupTentativeOccurrences } =
            await import("@/scripts/appointments/cleanup-tentative-occurrences");
          return cleanupTentativeOccurrences({
            maxPerRun: parseLimitParamOrDefault(req, MAX_TENTATIVE_SLOTS),
          });
        },
        summarize: (r) => ({
          slotsReleased: r.slotsReleased,
          appointmentsAffected: r.appointmentsAffected,
        }),
        items: (r) => ({ processed: r.slotsReleased }),
        failureMessage: "Failed to cleanup tentative slots",
      }),
  },

  // @cleanup-twin transfer-recordings
  "transfer-recordings": {
    meta: {
      title: "Copy recordings",
      description: "Queue the next session recording for permanent storage",
      operatorDescription: "Copies session recordings into permanent storage",
      category: "Recordings",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasRecordingTransferWork } =
          await import("@/lib/stream/recording-transfer-service");
        return hasRecordingTransferWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "transfer-recordings",
        run: async (req) => {
          parseLimitParam(req);
          const { dispatchBackgroundJob } =
            await import("@/lib/cron/dispatch-background");
          return dispatchBackgroundJob("transfer-recordings");
        },
        status: () => 202,
        failureMessage: "Recording copy sweep failed",
      }),
  },

  // @cleanup-twin vest-referral-credits
  "vest-referral-credits": {
    meta: {
      title: "Vest referral credits",
      description: "Vest qualifying referral credits",
      operatorDescription:
        "Makes referral credits available once the referral qualifies",
      category: "Earnings",
      manualRun: "inline",
    },
    idle: {
      hasWork: async (db, now, outOfTime) => {
        const { hasVestReferralWork } = await import("@/lib/referrals/vesting");
        return hasVestReferralWork(db, now, outOfTime);
      },
    },
    build: () =>
      cleanupRoute({
        job: "vest-referral-credits",
        run: async (req) => {
          const { runVestReferralCredits } =
            await import("@/lib/referrals/vesting");
          return runVestReferralCredits({
            limit: parseLimitParamOrDefault(req, MAX_REFERRAL_VESTS),
          });
        },
        summarize: (r) => ({
          scanned: r.scanned,
          vested: r.vested,
          voided: r.voided,
          deferred: r.deferred,
          budgetExhausted: r.budgetExhausted,
          held: r.held,
          failed: r.failed,
        }),
        failureMessage: "Failed to vest referral credits",
      }),
  },

  // @cleanup-twin wallet-low-balance
  "wallet-low-balance": {
    meta: {
      title: "Wallet low balance",
      description:
        "Warn organisations whose wallet balance fell below their floor",
      operatorDescription:
        "Warns organisations when their wallet balance falls below their set minimum",
      category: "Billing",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due three times a day in its window; a probe would save at most 90 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "wallet-low-balance",
        run: async (req) => {
          const { runWalletLowBalance } =
            await import("@/jobs/billing/wallet-low-balance");
          return runWalletLowBalance({
            limit: parseLimitParamOrDefault(req, MAX_ORG_LIFECYCLE_CLAIMS),
          });
        },
        failureMessage: "Failed to run the wallet low-balance check",
      }),
  },

  // @cleanup-twin wind-down-deactivated-orgs
  "wind-down-deactivated-orgs": {
    meta: {
      title: "Wind down organisations",
      description:
        "Queue Stream access and recording cleanup for deactivated organisations",
      operatorDescription:
        "Removes chat and video access and cleans up recordings for deactivated organisations",
      category: "Cleanup",
      manualRun: "inline",
    },
    idle: {
      alwaysRun:
        "Due three times a day in its window; a probe would save at most 90 calls a month.",
    },
    build: () =>
      cleanupRoute({
        job: "wind-down-deactivated-orgs",
        run: async () => {
          const { dispatchBackgroundJob } =
            await import("@/lib/cron/dispatch-background");
          return dispatchBackgroundJob("wind-down-deactivated-orgs");
        },
        status: () => 202,
        failureMessage: "Stream lifecycle dispatch failed",
      }),
  },
};

const handlerCache = new Map<string, CleanupRouteHandlers>();

export function getCleanupJobHandlers(
  slug: string,
): CleanupRouteHandlers | null {
  const cached = handlerCache.get(slug);
  if (cached) return cached;
  if (!Object.hasOwn(CLEANUP_JOB_BUILDERS, slug)) return null;
  const entry = CLEANUP_JOB_BUILDERS[slug];
  const built = entry.build();
  handlerCache.set(slug, built);
  return built;
}
