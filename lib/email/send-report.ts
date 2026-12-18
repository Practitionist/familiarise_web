import * as Sentry from "@sentry/nextjs";
import { terminalReason, type ResendErrorClass } from "./classify";

export type SendFailureKind = ResendErrorClass | "not_configured";

/** Why one inline send failed; the caller reports, `attempt()` never does. */
export interface SendFailure {
  kind: SendFailureKind;
  message: string;
}

// Lower is worse; null is a failure the relay retries and reports on exhaustion.
function rank(kind: SendFailureKind): number | null {
  if (kind === "not_configured") return 0;
  if (terminalReason(kind)) return 1;
  if (kind === "quota_monthly") return 2;
  if (kind === "quota_daily") return 3;
  return null;
}

function fingerprintOf(kind: SendFailureKind): [string, string] {
  const reason = terminalReason(kind);
  if (reason) return ["email-send-terminal", reason];
  if (kind === "quota_daily") return ["email-quota", "daily"];
  if (kind === "quota_monthly") return ["email-quota", "monthly"];
  return ["email-send-terminal", kind];
}

/**
 * One Sentry event for one message or one fan-out: only a missing key, a
 * terminal refusal or a quota, never a transient failure the relay will retry.
 */
export function reportSendFailures(
  emailType: string,
  failures: readonly SendFailure[],
  notAttempted = 0,
): void {
  const counts: Record<string, number> = {};
  let worst: { failure: SendFailure; rank: number } | null = null;
  for (const failure of failures) {
    counts[failure.kind] = (counts[failure.kind] ?? 0) + 1;
    const failureRank = rank(failure.kind);
    if (failureRank !== null && (!worst || failureRank < worst.rank)) {
      worst = { failure, rank: failureRank };
    }
  }
  if (!worst) return;
  const { kind, message } = worst.failure;
  // Only emailType is tagged: the recipient address is PII.
  Sentry.captureMessage(
    `email ${emailType}: ${failures.length} send(s) failed, worst ${kind}: ${message}`,
    {
      level: "error",
      fingerprint: fingerprintOf(kind),
      tags: { subsystem: "email", emailType },
      extra: { counts, ...(notAttempted > 0 ? { notAttempted } : {}) },
    },
  );
}
