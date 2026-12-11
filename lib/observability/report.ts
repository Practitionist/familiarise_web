/**
 * Shared Sentry capture helper — every call site in the codebase used to
 * repeat "normalize to Error, stamp subsystem/op/expected tags, pick a level"
 * inline (~80 sites, see PR #1062). Extracted once so that shape lives here.
 */

import * as Sentry from "@sentry/core";
import type { SeverityLevel } from "@sentry/core";
import { isCallersMalformedIdNow } from "@/lib/observability/caller-request";
import { isExpectedError } from "@/lib/observability/expected";
import {
  isDeadlock,
  isExclusionViolation,
  isPoolExhaustion,
  isUniqueViolation,
} from "@/lib/db/pg-errors";

/**
 * Marker that appears in the message of every event reporting a failed
 * `SystemEvent` write. It exists so `INFRA_TRANSIENT_PATTERNS` in
 * `sentry.shared.config.ts` can recognise that ONE call site and trickle it,
 * without a pattern broad enough to also swallow genuine database faults
 * elsewhere in the app.
 *
 * It lives here, in the reporting vocabulary, rather than next to its only
 * reporter: the throttle policy in the Sentry config has to be able to key on
 * it, and importing `lib/enterprise/system-events` to read a string would
 * drag Prisma into the Sentry initialiser. One constant, two readers, so the
 * marker and the pattern cannot drift.
 */
export const SYSTEM_EVENT_WRITE_FAILURE_MARKER = "[system-events] write failed";

export interface ReportOpts {
  subsystem: string;
  op?: string;
  /** true = a modelled outcome (an ANSWER, not a fault). Defaults to false. */
  expected?: boolean;
  /** Overrides the level derived from `expected`. */
  level?: SeverityLevel;
  extra?: Record<string, unknown>;
  /** Merged over the derived subsystem/op/expected tags — can override any of them. */
  tags?: Record<string, string>;
  contexts?: Record<string, Record<string, unknown>>;
  /** Stable grouping key; a run-level aggregate must not split per id. */
  fingerprint?: string[];
}

function buildSentryCaptureContext(opts: ReportOpts) {
  const expected = opts.expected ?? false;
  // expected:true defaults to "info"; expected:false leaves level unset so
  // Sentry's own default ("error") applies. An explicit opts.level always wins.
  const level = opts.level ?? (expected ? "info" : undefined);
  return {
    tags: {
      subsystem: opts.subsystem,
      ...(opts.op ? { op: opts.op } : {}),
      expected: String(expected),
      ...opts.tags,
    },
    ...(level ? { level } : {}),
    ...(opts.extra ? { extra: opts.extra } : {}),
    ...(opts.contexts ? { contexts: opts.contexts } : {}),
    ...(opts.fingerprint ? { fingerprint: opts.fingerprint } : {}),
  };
}

// FAMILIARISE_WEB-36: a thrown plain object (Razorpay's `{ statusCode, error }`)
// stringified to "[object Object]"; prefer its own description/message/code.
function normaliseError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === "string") return new Error(error);
  if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    const nested = obj.error as Record<string, unknown> | undefined;
    const statusCode = obj.statusCode;
    const detail =
      nested?.description ??
      obj.description ??
      nested?.message ??
      obj.message ??
      nested?.code ??
      obj.code;
    if (typeof detail === "string" || typeof detail === "number") {
      const withStatus =
        statusCode !== undefined
          ? `${detail} (statusCode: ${statusCode})`
          : String(detail);
      return new Error(withStatus);
    }
    try {
      return new Error(JSON.stringify(obj).slice(0, 500));
    } catch {
      return new Error(Object.prototype.toString.call(obj));
    }
  }
  return new Error(String(error));
}

/** Readable text for any thrown value; never "[object Object]". */
export function errorMessageOf(error: unknown): string {
  return normaliseError(error).message;
}

/**
 * #1696 / #1092 — Extract structured Postgres/Prisma error tags (`pool_exhaustion`,
 * `pg_code`, `pg_constraint`) and state-machine transition tags (`transition_entity`,
 * `transition_from`, `transition_to`) so Sentry alert rules and triage searches can
 * filter on SQLSTATE (`23P01` exclusion overlap, `23505` unique violation, `40001`
 * serialization failure, `40P01` deadlock, `55P03` lock timeout, `57014` statement
 * timeout) even when Prisma 7 + adapter-pg wraps raw SQL errors under
 * `meta.driverAdapterError.cause.originalCode`.
 */
function extractPgErrorTags(error: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isPoolExhaustion(error)) {
    out.pool_exhaustion = "true";
  }
  const msg =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : "";
  const errObj =
    error && typeof error === "object"
      ? (error as {
          code?: unknown;
          name?: unknown;
          entity?: unknown;
          to?: unknown;
          from?: unknown;
          cause?: { originalCode?: unknown };
          meta?: {
            code?: unknown;
            driverAdapterError?: { cause?: { originalCode?: unknown } };
          };
        })
      : undefined;
  const metaCode = errObj?.meta?.code;
  const driverCode =
    errObj?.meta?.driverAdapterError?.cause?.originalCode ??
    (errObj?.name === "DriverAdapterError"
      ? errObj?.cause?.originalCode
      : undefined);
  const prismaCode = errObj?.code;
  const sqlStateCandidate =
    typeof metaCode === "string"
      ? metaCode
      : typeof driverCode === "string"
        ? driverCode
        : undefined;

  if (isExclusionViolation(error)) {
    out.pg_code = "23P01";
    if (msg.includes("occurrence_no_confirmed_overlap")) {
      out.pg_constraint = "occurrence_no_confirmed_overlap";
    } else {
      const match = /constraint "([^"]+)"/i.exec(msg);
      if (match?.[1]) out.pg_constraint = match[1];
    }
  } else if (isUniqueViolation(error)) {
    out.pg_code = "23505";
  } else if (isDeadlock(error)) {
    out.pg_code = "40P01";
  } else if (
    prismaCode === "P2034" ||
    sqlStateCandidate === "40001" ||
    /(?:code[:\s`"]*40001\b|sqlstate[:\s`"(]*40001\b)/i.test(msg) ||
    /could not serialize access/i.test(msg)
  ) {
    out.pg_code = "40001";
  } else if (
    sqlStateCandidate === "55P03" ||
    /\b55P03\b|lock_not_available|could not obtain lock/i.test(msg)
  ) {
    out.pg_code = "55P03";
  } else if (
    sqlStateCandidate === "57014" ||
    /\b57014\b|canceling statement due to statement timeout/i.test(msg)
  ) {
    out.pg_code = "57014";
  } else if (
    typeof sqlStateCandidate === "string" &&
    /^[0-9A-Z]{5}$/.test(sqlStateCandidate)
  ) {
    out.pg_code = sqlStateCandidate;
  }

  if (
    prismaCode === "ILLEGAL_TRANSITION" ||
    errObj?.name === "IllegalTransitionError"
  ) {
    if (typeof errObj?.entity === "string" && errObj.entity) {
      out.transition_entity = errObj.entity;
    }
    if (typeof errObj?.to === "string" && errObj.to) {
      out.transition_to = errObj.to;
    }
    if (typeof errObj?.from === "string" && errObj.from) {
      out.transition_from = errObj.from;
    }
  }

  return out;
}

function safeJsonStringify(payload: Record<string, unknown>): string {
  try {
    const seen = new WeakSet<object>();
    return JSON.stringify(payload, (_key, value: unknown) => {
      if (typeof value === "bigint") return value.toString();
      if (value && typeof value === "object") {
        if (seen.has(value)) return "[Circular]";
        seen.add(value);
      }
      return value;
    });
  } catch {
    return JSON.stringify({
      event: payload.event ?? "observability.fault",
      kind: payload.kind ?? "unknown",
      subsystem: payload.subsystem ?? null,
      op: payload.op ?? null,
      level: payload.level ?? "error",
      message:
        typeof payload.message === "string"
          ? payload.message
          : "Unserializable fault payload",
      timestamp: new Date().toISOString(),
    });
  }
}

// Fault captures by error object. An expected capture is not recorded: at info
// it never reaches Sentry, so a later caller that judges it a fault still reports.
const reportedFaults = new WeakMap<object, string>();

/** The event id an error, or one it wraps as `cause` or `originalError`, was already reported under. */
function reportedFaultId(error: unknown): string | undefined {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === "object";
    depth++
  ) {
    const id = reportedFaults.get(current);
    if (id) return id;
    const link = current as { cause?: unknown; originalError?: unknown };
    current = link.cause ?? link.originalError;
  }
  return undefined;
}

/**
 * Report a caught fault or modelled outcome. Normalises non-Error throws and
 * returns the Sentry event ID (empty string if mocked/suppressed) so API
 * responses and UI error boundaries can surface a correlation reference.
 */
export function reportSentryError(error: unknown, opts: ReportOpts): string {
  // A fault is reported once: a rethrown or wrapped error answers with its first event id.
  const prior = reportedFaultId(error);
  if (prior) return prior;
  const normalised = normaliseError(error);
  const context = buildSentryCaptureContext(opts);
  const pgTags = extractPgErrorTags(error);
  const tags =
    Object.keys(pgTags).length > 0
      ? { ...pgTags, ...context.tags }
      : context.tags;
  if (
    !opts.expected &&
    !isExpectedError(error) &&
    !isCallersMalformedIdNow(error) &&
    opts.level !== "info"
  ) {
    console.error(
      safeJsonStringify({
        event: "observability.fault",
        kind: "exception",
        subsystem: opts.subsystem,
        op: opts.op ?? null,
        level: context.level,
        message: normalised.message,
        name: normalised.name,
        tags,
        extra: opts.extra ?? null,
        timestamp: new Date().toISOString(),
      }),
    );
  }
  const eventId = Sentry.captureException(normalised, {
    ...context,
    tags,
    extra: { ...(opts.extra ?? {}), thrown: error },
  });
  const id = typeof eventId === "string" ? eventId : "";
  if (id && !opts.expected && error && typeof error === "object") {
    reportedFaults.set(error, id);
  }
  return id;
}

/** Records `error` as the same fault as an event already sent, so reporting it again sends nothing. */
export function noteReportedFault(error: object, eventId: string): void {
  reportedFaults.set(error, eventId);
}

/** Sibling of `reportSentryError` for sites with no exception object to attach — idempotency short-circuits, race-losses, malformed-input rejections. */
export function reportSentryMessage(message: string, opts: ReportOpts): string {
  return captureReportMessage(message, opts);
}

/** Captures `message`, under `eventId` when given so a retried send keeps one identity. */
function captureReportMessage(
  message: string,
  opts: ReportOpts,
  eventId?: string,
): string {
  const context = buildSentryCaptureContext(opts);
  if (!opts.expected && (opts.level === "error" || opts.level === "fatal")) {
    console.error(
      safeJsonStringify({
        event: "observability.fault",
        kind: "message",
        subsystem: opts.subsystem,
        op: opts.op ?? null,
        level: context.level,
        message,
        tags: context.tags,
        extra: opts.extra ?? null,
        timestamp: new Date().toISOString(),
      }),
    );
  }
  const id = eventId
    ? Sentry.getCurrentScope().captureMessage(message, context.level, {
        captureContext: context,
        event_id: eventId,
      })
    : Sentry.captureMessage(message, context);
  return typeof id === "string" ? id : "";
}

/**
 * What became of a send: Sentry's transport answered 2xx (`accepted`) or
 * answered otherwise or dropped it (`refused`), or no answer came in time
 * (`uncertain`: the upload may still land).
 */
export type SentryDelivery = "accepted" | "refused" | "uncertain";

/**
 * {@link reportSentryMessage} under the caller's stable `eventId`, waiting up
 * to `timeoutMs` for the transport's answer. After an `uncertain` answer it
 * keeps listening for `lateWindowMs` and calls `onLateAccept` on a late 2xx.
 * A disabled client is `refused`: nothing can deliver.
 */
export async function reportSentryMessageDelivered(
  message: string,
  opts: ReportOpts,
  delivery: {
    eventId: string;
    timeoutMs: number;
    lateWindowMs: number;
    onLateAccept: () => void;
  },
): Promise<SentryDelivery> {
  const client = Sentry.getClient();
  if (!client?.getDsn() || client.getOptions().enabled === false) {
    reportSentryMessage(message, opts);
    return "refused";
  }
  const { eventId } = delivery;
  let answer: ((status: number | undefined) => void) | undefined;
  let late = false;
  let lateTimer: ReturnType<typeof setTimeout> | undefined;
  const off = client.on("afterSendEvent", (event, response) => {
    if (event.event_id !== eventId) return;
    const status = response.statusCode;
    if (!late) {
      answer?.(status);
      return;
    }
    stop();
    if (status !== undefined && status >= 200 && status < 300) {
      delivery.onLateAccept();
    }
  });
  function stop() {
    clearTimeout(lateTimer);
    off();
  }
  const answered = new Promise<number | undefined | "timeout">((resolve) => {
    answer = resolve;
    setTimeout(() => {
      // Set before resolving, so an answer landing in between counts as late.
      late = true;
      resolve("timeout");
    }, delivery.timeoutMs).unref();
  });
  try {
    captureReportMessage(message, opts, eventId);
  } catch (error) {
    stop();
    throw error;
  }
  const status = await answered;
  if (status === "timeout") {
    lateTimer = setTimeout(stop, delivery.lateWindowMs);
    lateTimer.unref();
    return "uncertain";
  }
  stop();
  return status !== undefined && status >= 200 && status < 300
    ? "accepted"
    : "refused";
}
