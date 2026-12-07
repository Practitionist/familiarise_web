/**
 * Shared webhook idempotency ledger and connectivity health probe.
 */
import { Prisma } from "@prisma/client";

import prisma, { type Tx } from "@/lib/prisma";
import {
  reportSentryError,
  reportSentryMessage,
} from "@/lib/observability/report";

export type WebhookClaim = { claimedAt: Date | null };

/** What storing a delivery answered: whether the caller may run it, and under which claim. */
export type WebhookReceipt = {
  isNew: boolean;
  eventRecordId?: string;
  claim?: WebhookClaim;
  /** When a reclaimed row was first stored; absent on the delivery that stores it. */
  receivedAt?: Date;
  /** The reclaimed row's failure before this claim cleared it; null when it held none. */
  priorError?: string | null;
};

export function toInputJson(value: unknown): Prisma.InputJsonValue {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(toInputJson);
  }
  if (typeof value === "object" && value !== null) {
    const out: { [key: string]: Prisma.InputJsonValue | null } = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = v === null ? null : toInputJson(v);
    }
    return out;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return "";
}

/** Terminal error prefixes skipped by background retry sweeps. */
export const TERMINAL_ERROR_PREFIXES = ["gave up:", "permanent:"] as const;

/** Formats a permanent unprocessable error marker for `WebhookEvent.error`. */
export function permanentFailure(reason: string): string {
  return `permanent: ${reason}`;
}

/** Formats the terminal marker for an event that kept failing until the retry cap. */
export function gaveUpFailure(reason: string): string {
  return `gave up: ${reason}`.slice(0, 500);
}

/**
 * Puts a terminal row back in the sweeper's queue: unclaimed, with no error.
 * A compare-and-set on the terminal error the caller read, so a row another
 * actor already moved is left alone. Returns whether this call moved it.
 */
export async function requeueTerminalWebhookEvent(
  tx: Tx,
  id: string,
  terminalError: string | null,
): Promise<boolean> {
  if (!isTerminalWebhookError(terminalError)) return false;
  const moved = await tx.webhookEvent.updateMany({
    where: { id, processed: false, error: terminalError },
    data: { error: null, claimedAt: null, processedAt: null },
  });
  return moved.count === 1;
}

/** What a re-drive tells its dispatch about how a failure reaches Sentry. */
export type WebhookRedrive = {
  /** The row's failure before this attempt's claim cleared it. */
  priorError?: string | null;
  /** The caller reports its run's new failures itself, once per run. */
  callerReports?: boolean;
};

/** The prefix the stuck-event sweeper writes when a re-drive itself throws. */
export const SWEEP_FAILED_PREFIX = "sweep-failed: ";

/** Marks the failure a claimed row keeps while an attempt is in flight. */
const IN_FLIGHT_PREFIX = "in flight after: ";

/** The failure a claim keeps on its row, marked so a reader can tell it is mid-attempt. */
export function inFlightFailure(error: string | null): string | null {
  if (error === null || error.startsWith(IN_FLIGHT_PREFIX)) return error;
  return `${IN_FLIGHT_PREFIX}${error}`.slice(0, 2000);
}

/** The row's last failure without the in-flight mark; null when it held none. */
export function priorWebhookFailure(error: string | null): string | null {
  if (error === null) return null;
  return error.startsWith(IN_FLIGHT_PREFIX)
    ? error.slice(IN_FLIGHT_PREFIX.length)
    : error;
}

/** A failure's kind: its text without the in-flight and sweep prefixes, uuids, long hex ids and numbers. */
export function webhookFailureKind(error: string): string {
  const failure = priorWebhookFailure(error) ?? "";
  return (
    failure.startsWith(SWEEP_FAILED_PREFIX)
      ? failure.slice(SWEEP_FAILED_PREFIX.length)
      : failure
  )
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "#",
    )
    .replace(/\b[0-9a-f]{8,}\b/gi, "#")
    .replace(/\d+/g, "#");
}

/**
 * True when an attempt's failure is news: the row held no failure before it,
 * or a different kind. Numbers and ids inside the text do not change the kind.
 */
export function isNewWebhookFailure(
  prior: string | null | undefined,
  next: string | null | undefined,
): boolean {
  if (next === null || next === undefined) return false;
  if (prior === null || prior === undefined) return true;
  return webhookFailureKind(prior) !== webhookFailureKind(next);
}

/** Returns true when `error` carries a terminal prefix that must never be retried. */
export function isTerminalWebhookError(error: string | null): boolean {
  if (error === null) return false;
  return TERMINAL_ERROR_PREFIXES.some((prefix) => error.startsWith(prefix));
}

/**
 * Lightweight DB connectivity check so webhook handlers return 503 during outages.
 */
export async function isDbHealthy(): Promise<boolean> {
  try {
    await prisma.user.findFirst({ select: { id: true } });
    return true;
  } catch (error) {
    reportSentryError(error, {
      subsystem: "webhooks",
      op: "isDbHealthy",
      expected: false,
    });
    return false;
  }
}

async function resolveExistingWebhookEvent(
  existing: {
    id: string;
    processed: boolean;
    error: string | null;
    claimedAt: Date | null;
    receivedAt: Date;
  },
  eventId: string,
  payload: unknown,
): Promise<WebhookReceipt> {
  if (existing.processed && existing.error === null) {
    console.log(
      `⚠️ Webhook event ${eventId} already processed successfully, skipping`,
    );
    return { isNew: false, eventRecordId: existing.id };
  }

  if (isTerminalWebhookError(existing.error)) {
    return { isNew: false, eventRecordId: existing.id };
  }

  // A finished failure is retried at once; a row whose failure is marked in flight waits out the lease.
  if (
    existing.error !== null &&
    priorWebhookFailure(existing.error) === existing.error
  ) {
    const claimedAt = new Date();
    const claimed = await prisma.webhookEvent.updateMany({
      where: {
        eventId,
        error: { not: null },
        processed: false,
        claimedAt: existing.claimedAt,
        NOT: TERMINAL_ERROR_PREFIXES.map((p) => ({
          error: { startsWith: p },
        })),
      },
      data: {
        processed: false,
        processedAt: null,
        error: inFlightFailure(existing.error),
        claimedAt,
        payload: toInputJson(payload),
      },
    });
    if (claimed.count === 0) {
      console.log(
        `⚠️ Webhook event ${eventId} claimed by another worker, skipping`,
      );
      return { isNew: false, eventRecordId: existing.id };
    }
    console.log(
      `🔄 Webhook event ${eventId} previously failed, allowing retry`,
    );
    return {
      isNew: true,
      eventRecordId: existing.id,
      claim: { claimedAt },
      receivedAt: existing.receivedAt,
      priorError: existing.error,
    };
  }

  const STALE_THRESHOLD_MS = 5 * 60 * 1000;
  const claimStamp = existing.claimedAt ?? existing.receivedAt;
  const age = Date.now() - new Date(claimStamp).getTime();
  if (age > STALE_THRESHOLD_MS) {
    const claimedAt = new Date();
    const claimed = await prisma.webhookEvent.updateMany({
      where: {
        eventId,
        processed: false,
        claimedAt: existing.claimedAt,
      },
      data: {
        processed: false,
        processedAt: null,
        claimedAt,
        payload: toInputJson(payload),
      },
    });
    if (claimed.count === 0) {
      console.log(
        `⚠️ Webhook event ${eventId} claimed by another worker, skipping`,
      );
      return { isNew: false, eventRecordId: existing.id };
    }
    console.log(
      `🔄 Webhook event ${eventId} stale (in-progress for ${Math.round(age / 1000)}s), allowing retry`,
    );
    return {
      isNew: true,
      eventRecordId: existing.id,
      claim: { claimedAt },
      receivedAt: existing.receivedAt,
      priorError: priorWebhookFailure(existing.error),
    };
  }

  console.log(
    `⚠️ Webhook event ${eventId} currently being processed, skipping`,
  );
  return { isNew: false, eventRecordId: existing.id };
}

/**
 * Records an inbound webhook delivery and claims execution rights atomically.
 * Concurrent workers facing active leases (< 5m) or unique violations receive `isNew: false`.
 */
export async function logWebhookEvent(
  provider: string,
  eventId: string,
  eventType: string,
  payload: unknown,
  signature?: string,
): Promise<WebhookReceipt> {
  try {
    const existing = await prisma.webhookEvent.findUnique({
      where: { eventId },
    });

    if (existing) {
      return resolveExistingWebhookEvent(existing, eventId, payload);
    }

    const event = await prisma.webhookEvent.create({
      data: {
        provider,
        eventId,
        eventType,
        payload: toInputJson(payload),
        signature,
        processed: false,
      },
    });

    return { isNew: true, eventRecordId: event.id, claim: { claimedAt: null } };
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      console.log(`⚠️ Webhook event ${eventId} duplicate (race condition)`);
      return { isNew: false };
    }
    throw error;
  }
}

/**
 * Closes out a webhook delivery attempt with a strictly advancing `claimedAt` stamp so completed
 * or errored rows can never match unclaimed stale-processing predicates or duplicate claims.
 */
export async function markWebhookEventProcessed(
  eventId: string,
  error?: string,
  claim?: WebhookClaim,
): Promise<void> {
  const hasError = error !== undefined;
  const nextClaimedAt = new Date(
    Math.max(Date.now(), (claim?.claimedAt?.getTime() ?? 0) + 1),
  );
  const data = {
    processed: !hasError,
    processedAt: hasError ? null : new Date(),
    claimedAt: nextClaimedAt,
    error: hasError ? error : null,
  };
  if (!claim) {
    await prisma.webhookEvent.update({ where: { eventId }, data });
    return;
  }
  const res = await prisma.webhookEvent.updateMany({
    where: { eventId, claimedAt: claim.claimedAt },
    data,
  });
  if (res.count === 0) {
    reportSentryMessage("Webhook completion fenced: claim was superseded", {
      subsystem: "webhooks",
      op: "markWebhookEventProcessed",
      expected: true,
      extra: { eventId, error: error ?? null },
    });
  }
}
