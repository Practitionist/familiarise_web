import * as Sentry from "@sentry/nextjs";
import { terminalReason, type ResendErrorClass } from "./classify";

export type SendFailureKind =
  | ResendErrorClass
  | "not_configured"
  /** The outbox row could not be written; the message went send-first. */
  | "stage_failed";

/** A send Resend refused as a different request under a key it already holds; staff review it. */
export const IDEMPOTENCY_MISMATCH_FINGERPRINT: [string, string] = [
  "email-idempotency-mismatch",
  "invalid_idempotent_request",
];

/** Why one inline send failed; the caller reports, `attempt()` never does. */
export interface SendFailure {
  kind: SendFailureKind;
  message: string;
  /** This refusal started a sending stop staff must hear of; a stop is reported once, by its first refusal. */
  stopAlert?: true;
}

/** One thing a run tells Sentry about; the lowest rank leads the run's one event. */
export interface RunAlert {
  message: string;
  fingerprint: [string, string];
  emailType: string;
  rank: number;
  extra?: Record<string, unknown>;
  /** A dead letter tags the event so the outbox alert rules find it. */
  deadLetter?: true;
}

// Lower is worse; null is a failure the relay retries and reports on exhaustion.
function rank(failure: SendFailure): number | null {
  const { kind } = failure;
  if (kind === "not_configured") return 0;
  if (terminalReason(kind)) return 1;
  if (kind === "idempotency_mismatch") return 4;
  if (kind === "stage_failed") return 5;
  if (!failure.stopAlert) return null;
  if (kind === "quota_monthly") return 2;
  if (kind === "quota_daily") return 3;
  return 6;
}

function fingerprintOf(kind: SendFailureKind): [string, string] {
  const reason = terminalReason(kind);
  if (reason) return ["email-send-terminal", reason];
  if (kind === "idempotency_mismatch")
    return [...IDEMPOTENCY_MISMATCH_FINGERPRINT];
  if (kind === "quota_daily") return ["email-quota", "daily"];
  if (kind === "quota_monthly") return ["email-quota", "monthly"];
  if (kind === "stage_failed") return ["email-stage-failed", "outbox"];
  if (kind === "rate_limited" || kind === "unknown_rate_limit") {
    return ["email-sending-stop", "rate_limit"];
  }
  return ["email-send-terminal", kind];
}

/** A run's alerts, sent to Sentry as one event by {@link RunReport.flush}. */
export interface RunReport {
  add(alert: RunAlert): void;
  /** One alert for a list of send failures, led by the worst, with counts by kind. */
  addFailures(
    emailType: string,
    failures: readonly SendFailure[],
    notAttempted?: number,
  ): void;
  /** Sends the one event, if any alert was added, and empties the report. */
  flush(): void;
}

export function createRunReport(): RunReport {
  let alerts: RunAlert[] = [];
  return {
    add(alert) {
      alerts.push(alert);
    },
    addFailures(emailType, failures, notAttempted = 0) {
      const counts: Record<string, number> = {};
      let worst: { failure: SendFailure; rank: number } | null = null;
      for (const failure of failures) {
        counts[failure.kind] = (counts[failure.kind] ?? 0) + 1;
        const failureRank = rank(failure);
        if (failureRank !== null && (!worst || failureRank < worst.rank)) {
          worst = { failure, rank: failureRank };
        }
      }
      if (!worst) return;
      const { kind, message } = worst.failure;
      alerts.push({
        message: `email ${emailType}: ${failures.length} send(s) failed, worst ${kind}: ${message}`,
        fingerprint: fingerprintOf(kind),
        emailType,
        rank: worst.rank,
        extra: { counts, ...(notAttempted > 0 ? { notAttempted } : {}) },
      });
    },
    flush() {
      if (alerts.length === 0) return;
      const [lead, ...rest] = [...alerts].sort((a, b) => a.rank - b.rank);
      alerts = [];
      // Only emailType is tagged: the recipient address is PII.
      Sentry.captureMessage(lead.message, {
        level: "error",
        fingerprint: lead.fingerprint,
        tags: {
          subsystem: "email",
          emailType: lead.emailType,
          ...(lead.deadLetter ? { outbox_dead_letter: "true" } : {}),
        },
        extra: {
          ...lead.extra,
          ...(rest.length > 0
            ? { alsoReported: rest.map((alert) => alert.message) }
            : {}),
        },
      });
    },
  };
}

/**
 * One Sentry event for one message or one fan-out: only a missing key, a
 * terminal refusal, an idempotency mismatch, a stop's first refusal or a failed
 * outbox write, never a failure the relay retries.
 */
export function reportSendFailures(
  emailType: string,
  failures: readonly SendFailure[],
  notAttempted = 0,
): void {
  const report = createRunReport();
  report.addFailures(emailType, failures, notAttempted);
  report.flush();
}
