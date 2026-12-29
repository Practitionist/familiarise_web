import { planTypeWord } from "@/lib/labels/plan-labels";
import { Redis } from "@upstash/redis";
import redisClient, {
  withCircuitBreaker,
  checkRedisHealth,
} from "../lib/redis";
import {
  RELEASE_LOCK_SCRIPT,
  RENEW_LOCK_SCRIPT,
  SLOT_BATCH_ACQUIRE_SCRIPT,
  SLOT_BATCH_RELEASE_SCRIPT,
  SLOT_BATCH_RENEW_SCRIPT,
} from "../lib/redis-mock";
import crypto from "crypto";
import * as Sentry from "@sentry/nextjs";
import { SCHEDULING_INTERVAL_MS } from "../lib/appointments/occurrences";
import { SlotLockError } from "./errors/SlotLockError";
import { Refusal } from "../lib/errors/refusal";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One warning-level Sentry log per contended acquisition (slow path only; a
 * modelled outcome, not a fault). Tagged by atom family, a closed set — the key
 * itself embeds ids and would be an unbounded-cardinality tag. Never throws.
 */
function reportLockContention(
  family: string,
  detail: Record<string, unknown>,
): void {
  try {
    Sentry.logger.warn("booking lock contended", {
      tags: { subsystem: "booking", op: "lock-contention", family },
      ...detail,
    });
  } catch {
    // Telemetry must never be the reason a booking fails.
  }
}

export class LockContentionError extends Error {
  readonly code = "LOCK_CONTENTION" as const;
  constructor(
    readonly key: string,
    readonly attempts: number,
  ) {
    super(`Failed to acquire lock for ${key} after ${attempts} attempts`);
    this.name = "LockContentionError";
  }
}

export class EventCheckoutLockUnavailableError extends Error {
  readonly httpStatus = 503 as const;
  readonly code = "EVENT_CHECKOUT_LOCK_UNAVAILABLE" as const;
  constructor(readonly appointmentType: string) {
    super(
      `Cannot secure a checkout lock for this ${planTypeWord(appointmentType)} right now (locking service unavailable). Please try again shortly.`,
    );
    this.name = "EventCheckoutLockUnavailableError";
  }
}

export class EventFullError extends Error {
  readonly httpStatus = 409 as const;
  readonly code = "EVENT_SOLD_OUT" as const;
  constructor(readonly appointmentType: string) {
    super(
      `This ${planTypeWord(appointmentType)} is sold out. Your card was not charged.`,
    );
    this.name = "EventFullError";
  }
}

export class BookingLockUnavailableError extends Error {
  readonly httpStatus = 503 as const;
  readonly code = "BOOKING_LOCK_UNAVAILABLE" as const;
  constructor(readonly context: string) {
    super(
      `Cannot secure a booking lock (${context}) right now (locking service unavailable). Please try again shortly.`,
    );
    this.name = "BookingLockUnavailableError";
  }
}

// ============================================================================
// Type Definitions & Configuration
// ============================================================================

export interface ApprovalLock {
  key: string;
  value: string;
  ttl: number;
  acquiredAt: number;
  client: Redis;
  /** The acquire's per-call bound, kept for the release. */
  callTimeoutMs?: number;
}

/** No Redis call a lock makes runs longer: a slow Redis is an unavailable Redis (503), never unlocked. */
const REDIS_CALL_TIMEOUT_MS = 1_500;

export interface LockRetryConfig {
  retryCount: number;
  retryDelay: number;
  retryJitter: number;
  exponentialBackoff: boolean;
  driftFactor: number;
  /** Bounds each Redis call (default REDIS_CALL_TIMEOUT_MS); a stalled call fails the acquire at once, never retried. */
  callTimeoutMs?: number;
  /** Epoch ms past which the acquire makes no Redis call and no retry wait; out of time reads as contention. */
  deadlineAt?: number;
}

const DEFAULT_RETRY_CONFIG: LockRetryConfig = {
  retryCount: 10,
  retryDelay: 200,
  retryJitter: 200,
  exponentialBackoff: true,
  driftFactor: 0.01,
};

export const REQUEST_PATH_RETRY_CONFIG: LockRetryConfig = {
  ...DEFAULT_RETRY_CONFIG,
  retryCount: 5,
};

/** All the lock waiting one buyer request may do, across every tier it takes. */
export const REQUEST_LOCK_BUDGET_MS = 8_000;

/**
 * One deadline for a request's lock tiers: pass the same value to each tier, so
 * a wait spent on one tier is not available to the next. Out of time reads as
 * contention, the tier's own busy answer. `until` (ms epoch) ends the wait
 * sooner when the request's own budget leaves less.
 */
export function requestLockBudget(until?: number): LockRetryConfig {
  const deadlineAt = Date.now() + REQUEST_LOCK_BUDGET_MS;
  return {
    ...REQUEST_PATH_RETRY_CONFIG,
    deadlineAt: until === undefined ? deadlineAt : Math.min(deadlineAt, until),
  };
}

/**
 * The allocator's wait per lock tier (appointment, expert, learner):
 * at most ~0.9 s, so three tiers stay inside the allocate request budget.
 */
export const ALLOCATOR_LOCK_RETRY_CONFIG: LockRetryConfig = {
  ...DEFAULT_RETRY_CONFIG,
  retryCount: 2,
  retryJitter: 150,
};

/** A sweep's wait for one booking's lock: ~0.9 s of backoff and 1.5 s per Redis call, then the booking waits for the next run. */
export const SWEEP_LOCK_RETRY_CONFIG = {
  ...DEFAULT_RETRY_CONFIG,
  retryCount: 2,
  retryJitter: 150,
  callTimeoutMs: 1_500,
} satisfies LockRetryConfig;

const DEFAULT_LOCK_TTL = 60000;

/**
 * One checkout attempt plus slack; renewed per attempt. An event key held by
 * a crashed invocation stalls that event's sales for at most this long.
 */
export const CHECKOUT_LOCK_TTL_MS: Record<string, number> = {
  CONSULTATION: 60_000,
  MENTORSHIP: 45_000,
  WEBINAR: 45_000,
  CLASS: 45_000,
};

// ============================================================================
// Core Lock Operations
// ============================================================================

function generateLockValue(): string {
  // Random v4, not newId(): a lock token only its holder can present.
  return crypto.randomUUID();
}

function calculateRetryDelay(attempt: number, config: LockRetryConfig): number {
  const baseDelay = config.exponentialBackoff
    ? config.retryDelay * Math.pow(2, attempt)
    : config.retryDelay;
  const jitter = Math.random() * config.retryJitter;
  return baseDelay + jitter;
}

/** A Redis call that outlived its bound; the TTL frees any key it set later. */
class RedisCallTimeout extends Error {
  constructor(ms: number) {
    super(`Redis call timed out after ${ms} ms`);
    this.name = "RedisCallTimeout";
  }
}

/** `pending`, or a RedisCallTimeout after `ms`. */
async function withCallTimeout<T>(
  pending: Promise<T>,
  ms: number = REDIS_CALL_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RedisCallTimeout(ms)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The two bounds on a Redis call: its own, and the request's deadline. */
type CallBounds = Pick<LockRetryConfig, "callTimeoutMs" | "deadlineAt">;

/**
 * The next Redis call's bound: the smaller of the per-call bound and the time
 * left before `deadlineAt`, and whether the deadline is what limits it. A tie is
 * the deadline's, since a caller may size the per-call bound to the time left.
 */
function callBound(config: CallBounds): {
  ms: number;
  byDeadline: boolean;
} {
  const perCall = config.callTimeoutMs ?? REDIS_CALL_TIMEOUT_MS;
  if (config.deadlineAt === undefined) {
    return { ms: perCall, byDeadline: false };
  }
  const left = config.deadlineAt - Date.now();
  return { ms: Math.min(perCall, left), byDeadline: left <= perCall };
}

/**
 * The health probe under the next call's bound. A stalled PING is Redis
 * unavailable for this caller only, never cached as unhealthy; a PING the
 * deadline cut short is out of time, the tier's busy answer.
 */
async function probeRedis(
  config: CallBounds,
): Promise<"healthy" | "unavailable" | "out-of-time"> {
  const { ms, byDeadline } = callBound(config);
  if (ms <= 0) return "out-of-time";
  try {
    const healthy = await withCallTimeout(checkRedisHealth(), ms);
    return healthy ? "healthy" : "unavailable";
  } catch (error: unknown) {
    return error instanceof RedisCallTimeout && byDeadline
      ? "out-of-time"
      : "unavailable";
  }
}

async function acquireLockWithRetry(
  key: string,
  ttl: number,
  config: LockRetryConfig = DEFAULT_RETRY_CONFIG,
): Promise<ApprovalLock> {
  const client = redisClient as Redis;
  const value = generateLockValue();
  const effectiveTTL = Math.floor(ttl * (1 - config.driftFactor));
  const startTime = Date.now();

  for (let attempt = 0; attempt <= config.retryCount; attempt++) {
    const { ms: bound, byDeadline } = callBound(config);
    if (bound <= 0) {
      throw new LockContentionError(key, attempt);
    }
    let pending: Promise<unknown> | null = null;
    try {
      pending = client.set(key, value, { nx: true, px: effectiveTTL });
      const result = await withCallTimeout(pending, bound);

      if (result === "OK") {
        const duration = Date.now() - startTime;
        console.log(
          JSON.stringify({
            event: "lock_acquired",
            key,
            attempts: attempt + 1,
            duration_ms: duration,
            ttl: effectiveTTL,
            timestamp: new Date().toISOString(),
          }),
        );

        return {
          key,
          value,
          ttl: effectiveTTL,
          acquiredAt: Date.now(),
          client,
          callTimeoutMs: config.callTimeoutMs,
        };
      }

      if (attempt < config.retryCount) {
        const delay = calculateRetryDelay(attempt, config);
        if (
          config.deadlineAt !== undefined &&
          Date.now() + delay >= config.deadlineAt
        ) {
          throw new LockContentionError(key, attempt + 1);
        }
        console.log(
          JSON.stringify({
            event: "lock_retry",
            key,
            attempt: attempt + 1,
            delay_ms: delay,
            timestamp: new Date().toISOString(),
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    } catch (error: unknown) {
      // Out of time after a refused SET: no key of ours to clean up.
      if (error instanceof LockContentionError) throw error;
      console.error(
        JSON.stringify({
          event: "lock_error",
          key,
          attempt: attempt + 1,
          error: getErrorMessage(error),
          timestamp: new Date().toISOString(),
        }),
      );
      // Cut short by the deadline, not by its own bound. The clock can still read a
      // millisecond short of the deadline when its timer fires, so it is not asked again.
      const outOfTime = error instanceof RedisCallTimeout && byDeadline;
      // The SET may have landed before the error: delete it only if it is ours,
      // so neither the retry nor the next caller meets our own key as contention.
      if (!outOfTime) {
        await releaseIfOurs(client, key, value, config.deadlineAt);
      }
      // An abandoned SET may land after that release: give the key back when it settles.
      if (error instanceof RedisCallTimeout && pending) {
        const release = () => releaseIfOurs(client, key, value);
        void pending.then(release, release);
      }

      // Out of time is contention, not a breaker failure.
      if (outOfTime) {
        throw new LockContentionError(key, attempt + 1);
      }
      if (attempt === config.retryCount || error instanceof RedisCallTimeout) {
        throw error;
      }
    }
  }

  const totalDuration = Date.now() - startTime;
  console.log(
    JSON.stringify({
      event: "lock_contention_exhausted",
      key,
      attempts: config.retryCount + 1,
      duration_ms: totalDuration,
      timestamp: new Date().toISOString(),
    }),
  );
  throw new LockContentionError(key, config.retryCount + 1);
}

async function acquireGuarded(
  key: string,
  ttl: number,
  context: string,
  config: LockRetryConfig = REQUEST_PATH_RETRY_CONFIG,
): Promise<ApprovalLock> {
  const probe = await probeRedis(config);
  if (probe === "out-of-time") {
    throw new LockContentionError(key, 0);
  }
  if (probe === "unavailable") {
    throw new BookingLockUnavailableError(context);
  }

  let lock: ApprovalLock | LockContentionError;
  try {
    lock = await withCircuitBreaker<ApprovalLock | LockContentionError>(
      async () => {
        try {
          return await acquireLockWithRetry(key, ttl, config);
        } catch (error) {
          if (error instanceof LockContentionError) return error;
          throw error;
        }
      },
    );
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        event: "booking_lock_unavailable",
        key,
        context,
        error: getErrorMessage(error),
        timestamp: new Date().toISOString(),
      }),
    );
    throw new BookingLockUnavailableError(context);
  }

  if (lock instanceof LockContentionError) {
    // Every booking atom, event checkout included, contends through here.
    reportLockContention(context, { key, attempts: lock.attempts });
    throw lock;
  }
  return lock;
}

/** Best-effort compare-and-delete of a key this process may have written; never throws. */
async function releaseIfOurs(
  client: Redis,
  key: string,
  value: string,
  deadlineAt?: number,
): Promise<void> {
  const left =
    deadlineAt === undefined ? REDIS_CALL_TIMEOUT_MS : deadlineAt - Date.now();
  // Past the caller's deadline no further call starts; the TTL frees the key.
  if (left <= 0) return;
  try {
    await withCallTimeout(
      client.eval(RELEASE_LOCK_SCRIPT, [key], [value]),
      Math.min(REDIS_CALL_TIMEOUT_MS, left),
    );
  } catch {
    // The TTL still frees the key; the caller's own error is the one to report.
  }
}

async function releaseLock(lock: ApprovalLock): Promise<void> {
  try {
    const result = await withCallTimeout(
      lock.client.eval(RELEASE_LOCK_SCRIPT, [lock.key], [lock.value]),
      lock.callTimeoutMs,
    );

    const heldDuration = Date.now() - lock.acquiredAt;

    if (result === 1) {
      console.log(
        JSON.stringify({
          event: "lock_released",
          key: lock.key,
          held_duration_ms: heldDuration,
          timestamp: new Date().toISOString(),
        }),
      );
    } else {
      console.log(
        JSON.stringify({
          event: "lock_already_released",
          key: lock.key,
          reason: "value_mismatch_or_expired",
          held_duration_ms: heldDuration,
          timestamp: new Date().toISOString(),
        }),
      );
      try {
        const family = lock.key.split(":")[0] || "unknown";
        Sentry.logger?.warn("booking lock expired before release", {
          family,
          held_duration_ms: heldDuration,
        });
        Sentry.metrics?.count("booking.lock_already_released", 1, {
          attributes: { family },
        });
      } catch {
        // Telemetry must never be the reason a booking fails.
      }
    }
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        event: "lock_release_error",
        key: lock.key,
        error: getErrorMessage(error),
        timestamp: new Date().toISOString(),
      }),
    );
  }
}

/** Re-arm one key; false when it is no longer ours or Redis did not answer inside the call bound. */
export async function extendLock(
  lock: ApprovalLock,
  additionalTtl: number = 30000,
): Promise<boolean> {
  try {
    const result = await withCallTimeout(
      lock.client.eval(
        RENEW_LOCK_SCRIPT,
        [lock.key],
        [lock.value, additionalTtl.toString()],
      ),
      lock.callTimeoutMs,
    );

    if (result === 1) {
      console.log(
        JSON.stringify({
          event: "lock_extended",
          key: lock.key,
          additional_ttl_ms: additionalTtl,
          timestamp: new Date().toISOString(),
        }),
      );
      return true;
    }

    console.warn(
      JSON.stringify({
        event: "lock_extension_failed",
        key: lock.key,
        reason: "lock_ownership_lost",
        timestamp: new Date().toISOString(),
      }),
    );
    try {
      const family = lock.key.split(":")[0] || "unknown";
      Sentry.logger?.warn("booking lock extension failed — ownership lost", {
        family,
        additional_ttl_ms: additionalTtl,
      });
      Sentry.metrics?.count("booking.lock_ownership_lost", 1, {
        attributes: { family },
      });
    } catch {
      // Telemetry must never be the reason a booking fails.
    }
    return false;
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        event: "lock_extension_error",
        key: lock.key,
        error: getErrorMessage(error),
        timestamp: new Date().toISOString(),
      }),
    );
    return false;
  }
}

// ============================================================================
// Public API - Approval & Digital Product Purchase Locks
// ============================================================================

export async function lockConsultationApproval(
  consultationId: string,
  ttl: number = DEFAULT_LOCK_TTL,
): Promise<ApprovalLock> {
  const key = `consultation-approval:${consultationId}`;
  try {
    return await acquireGuarded(key, ttl, "consultation-approval");
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new Error(
      "Lock contention: Another approval is in progress for this consultation. Please try again.",
    );
  }
}

export const APPROVAL_LOCK_TTL_MS = 45_000;

export async function lockMentorshipApproval(
  mentorshipId: string,
  ttl: number = DEFAULT_LOCK_TTL,
): Promise<ApprovalLock> {
  const key = `mentorship-approval:${mentorshipId}`;
  try {
    return await acquireGuarded(key, ttl, "mentorship-approval");
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new Error(
      "Lock contention: Another approval is in progress for this mentorship. Please try again.",
    );
  }
}

export async function lockApprovalPaymentMint(
  kind: "CONSULTATION" | "TRIAL",
  id: string,
  ttl: number = DEFAULT_LOCK_TTL,
): Promise<ApprovalLock> {
  const key = `approval-payment-mint:${kind.toLowerCase()}:${id}`;
  try {
    return await acquireGuarded(key, ttl, "approval-payment-mint");
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new Error(
      "Lock contention: a payment link is already being created for this request. Please try again.",
    );
  }
}

const DIGITAL_PRODUCT_PURCHASE_LOCK_TTL_MS = 30_000;

export class DigitalProductPurchaseInProgressError extends Error {
  readonly code = "DIGITAL_PRODUCT_PURCHASE_IN_PROGRESS" as const;
  readonly httpStatus = 409 as const;
  constructor() {
    super("This purchase is already being started. Please try again.");
    this.name = "DigitalProductPurchaseInProgressError";
  }
}

/** One order mint or free claim per (product, buyer) at a time. */
export async function lockDigitalProductPurchase<T>(
  productId: string,
  buyerId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = `digital-product-purchase:${productId}:${buyerId}`;
  let lock: ApprovalLock;
  try {
    lock = await acquireGuarded(
      key,
      DIGITAL_PRODUCT_PURCHASE_LOCK_TTL_MS,
      "digital-product-purchase",
    );
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new DigitalProductPurchaseInProgressError();
  }
  try {
    return await fn();
  } finally {
    await releaseLock(lock);
  }
}

export async function unlockApproval(lock: ApprovalLock): Promise<void> {
  await releaseLock(lock);
}

export class ApprovalLockLostError extends Error {
  readonly code = "APPROVAL_LOCK_LOST";
  readonly httpStatus = 409;
  readonly key: string;
  constructor(key: string) {
    super(
      "This request is being processed by another action. Please refresh and try again.",
    );
    this.name = "ApprovalLockLostError";
    this.key = key;
  }
}

export async function renewApprovalLock(
  lock: ApprovalLock | null | undefined,
  ttl: number = APPROVAL_LOCK_TTL_MS,
): Promise<void> {
  if (!lock) return;
  if (!(await extendLock(lock, ttl))) throw new ApprovalLockLostError(lock.key);
}

// ============================================================================
// Public API - Slot Booking Locks (30-minute interval atoms)
// ============================================================================

const SLOT_ATOM_MS = SCHEDULING_INTERVAL_MS;

const INTERVAL_RETRY_CONFIG: LockRetryConfig = {
  ...DEFAULT_RETRY_CONFIG,
  retryCount: 5,
};

export const CHECKOUT_WAIT_RETRY_CONFIG: LockRetryConfig = {
  ...DEFAULT_RETRY_CONFIG,
  retryCount: 5,
};

export class EventCheckoutBusyError extends Error {
  readonly httpStatus = 409 as const;
  readonly retryAfterSeconds = 10;
  readonly code = "EVENT_CHECKOUT_BUSY";
  constructor(
    readonly appointmentType: string,
    /** Who is refused: a buyer, or the host changing the event. */
    refused: "buyer" | "host" = "buyer",
  ) {
    const kind = planTypeWord(appointmentType);
    super(
      refused === "host"
        ? `Someone is booking a seat on this ${kind} right now. Please try again in a few seconds.`
        : `Another user is currently checking out this ${kind}. Please try again in a few seconds.`,
    );
    this.name = "EventCheckoutBusyError";
  }
}

export class LearnerBookingBusyError extends Error {
  readonly httpStatus = 409 as const;
  readonly retryAfterSeconds = 30;
  readonly code = "LEARNER_BOOKING_BUSY";
  constructor() {
    super(
      "Another booking is already in progress for your account. Please try again in a moment.",
    );
    this.name = "LearnerBookingBusyError";
  }
}

export function slotAtomStarts(startsAt: Date, endsAt: Date): Date[] {
  const floored = Math.floor(startsAt.getTime() / SLOT_ATOM_MS) * SLOT_ATOM_MS;
  const atoms: Date[] = [];
  for (let t = floored; t < endsAt.getTime(); t += SLOT_ATOM_MS) {
    atoms.push(new Date(t));
  }
  return atoms;
}

/** One profile's interval a write makes busy; a batch spans every profile the write touches. */
export interface SlotBatchEntry {
  expertProfileId: string;
  startsAt: Date | string;
  endsAt: Date | string;
}

/**
 * A held slot batch: one lock per atom key, all sharing one value, so the
 * batch renews and releases in one round trip and each key still releases on
 * its own compare-value.
 */
export type SlotBatchGrant = ApprovalLock[];

const SLOT_KEY_PREFIX = "slot-booking:";

function slotKey(expertProfileId: string, atom: Date): string {
  return `${SLOT_KEY_PREFIX}${expertProfileId}:${atom.toISOString()}`;
}

/** The interval a slot key names, so a refused batch can say which times are taken. */
export function parseSlotKey(
  key: string,
): { expertProfileId: string; startsAt: Date; endsAt: Date } | null {
  if (!key.startsWith(SLOT_KEY_PREFIX)) return null;
  const rest = key.slice(SLOT_KEY_PREFIX.length);
  const split = rest.indexOf(":");
  if (split <= 0) return null;
  const startsAt = new Date(rest.slice(split + 1));
  if (Number.isNaN(startsAt.getTime())) return null;
  return {
    expertProfileId: rest.slice(0, split),
    startsAt,
    endsAt: new Date(startsAt.getTime() + SLOT_ATOM_MS),
  };
}

/** A learner's own time in a 1:1: busy for that user whoever the expert is. */
export interface LearnerTimeEntry {
  userId: string;
  startsAt: Date | string;
  endsAt: Date | string;
}

const LEARNER_KEY_PREFIX = "learner-time:";

/**
 * Every half-hour atom of every learner entry, de-duplicated and sorted. These
 * keys exist only as Postgres advisory locks inside a 1:1 write transaction;
 * nothing sets them in Redis, where the learner key serialises the learner.
 */
export function learnerTimeKeys(
  entries: readonly LearnerTimeEntry[],
): string[] {
  const keys = new Set<string>();
  for (const entry of entries) {
    for (const atom of slotAtomStarts(
      new Date(entry.startsAt),
      new Date(entry.endsAt),
    )) {
      keys.add(`${LEARNER_KEY_PREFIX}${entry.userId}:${atom.toISOString()}`);
    }
  }
  return [...keys].sort(byCodeUnit);
}

/** The learner and half-hour a learner key names. */
export function parseLearnerTimeKey(
  key: string,
): { userId: string; startsAt: Date; endsAt: Date } | null {
  if (!key.startsWith(LEARNER_KEY_PREFIX)) return null;
  const rest = key.slice(LEARNER_KEY_PREFIX.length);
  const split = rest.indexOf(":");
  if (split <= 0) return null;
  const startsAt = new Date(rest.slice(split + 1));
  if (Number.isNaN(startsAt.getTime())) return null;
  return {
    userId: rest.slice(0, split),
    startsAt,
    endsAt: new Date(startsAt.getTime() + SLOT_ATOM_MS),
  };
}

/** A held batch as one entry per atom: the same keys, for the database's locks on them. */
export function slotGrantEntries(grant: SlotBatchGrant): SlotBatchEntry[] {
  return grant.flatMap((lock) => {
    const atom = parseSlotKey(lock.key);
    return atom ? [atom] : [];
  });
}

/** Every atom key of every entry, de-duplicated and sorted (a total order across profiles). */
export function slotBatchKeys(entries: readonly SlotBatchEntry[]): string[] {
  const keys = new Set<string>();
  for (const entry of entries) {
    const start = new Date(entry.startsAt);
    const end = new Date(entry.endsAt);
    const atoms = slotAtomStarts(start, end);
    if (atoms.length === 0) {
      const fmt = (d: Date, raw: Date | string) =>
        Number.isNaN(d.getTime())
          ? `unparseable(${String(raw)})`
          : d.toISOString();
      throw new Error(
        `slot batch: empty interval ${fmt(start, entry.startsAt)} → ${fmt(end, entry.endsAt)}`,
      );
    }
    for (const atom of atoms) keys.add(slotKey(entry.expertProfileId, atom));
  }
  // Code-unit order: the lock order must not depend on the runtime's locale.
  return [...keys].sort(byCodeUnit);
}

function evalWithTimeout(
  client: Redis,
  script: string,
  keys: string[],
  args: string[],
): Promise<unknown> {
  return withCallTimeout(client.eval(script, keys, args));
}

/** The slot batch ran out of the request's time: not granted, and no atom is known to be held. */
const BATCH_OUT_OF_TIME = { ok: false as const, heldKeys: [] as string[] };

/**
 * All-or-nothing, never waits: one Lua call sets every key with NX semantics,
 * or sets none and answers which keys are held. Redis down or slow throws
 * BookingLockUnavailableError. Each call is also bounded by `bounds.deadlineAt`:
 * past it nothing more is sent and the answer is not-ok with no held key.
 */
export async function tryLockSlotBatch(
  entries: readonly SlotBatchEntry[],
  ttlMs: number = DEFAULT_LOCK_TTL,
  bounds: CallBounds = {},
): Promise<
  { ok: true; grant: SlotBatchGrant } | { ok: false; heldKeys: string[] }
> {
  const keys = slotBatchKeys(entries);
  const probe = await probeRedis(bounds);
  if (probe === "out-of-time") return BATCH_OUT_OF_TIME;
  if (probe === "unavailable") {
    throw new BookingLockUnavailableError("slot-batch");
  }
  const { ms: bound, byDeadline } = callBound(bounds);
  if (bound <= 0) return BATCH_OUT_OF_TIME;
  const client = redisClient as Redis;
  const value = generateLockValue();
  const ttl = Math.floor(ttlMs * (1 - DEFAULT_RETRY_CONFIG.driftFactor));
  let result: unknown;
  let pending: Promise<unknown> | null = null;
  try {
    result = await withCircuitBreaker(async () => {
      pending = client.eval(SLOT_BATCH_ACQUIRE_SCRIPT, keys, [
        value,
        String(ttl),
      ]);
      try {
        return await withCallTimeout(pending, bound);
      } catch (error: unknown) {
        // Cut short by the deadline, not by its own bound: out of time, no breaker failure.
        if (error instanceof RedisCallTimeout && byDeadline) {
          return BATCH_OUT_OF_TIME;
        }
        throw error;
      }
    });
  } catch (error: unknown) {
    // The script may have run (or still run) after we gave up, and a script
    // error does not roll back: give back whatever it set under our value.
    releaseAbandonedBatch(client, keys, value, pending);
    console.error(
      JSON.stringify({
        event: "booking_lock_unavailable",
        context: "slot-batch",
        keys: keys.length,
        error: getErrorMessage(error),
        timestamp: new Date().toISOString(),
      }),
    );
    throw new BookingLockUnavailableError("slot-batch");
  }
  if (result === BATCH_OUT_OF_TIME) {
    // The abandoned script may still set the keys: give them back when it settles.
    releaseAbandonedBatch(client, keys, value, pending);
    return BATCH_OUT_OF_TIME;
  }
  const heldKeys = Array.isArray(result)
    ? result.filter((k): k is string => typeof k === "string")
    : [];
  if (heldKeys.length > 0) return { ok: false, heldKeys };
  const acquiredAt = Date.now();
  return {
    ok: true,
    grant: keys.map((key) => ({ key, value, ttl, acquiredAt, client })),
  };
}

/** Compare-value DEL now and again once the abandoned acquire settles; never throws. */
function releaseAbandonedBatch(
  client: Redis,
  keys: string[],
  value: string,
  pending: Promise<unknown> | null,
): void {
  const release = () =>
    evalWithTimeout(client, SLOT_BATCH_RELEASE_SCRIPT, keys, [value]).catch(
      () => null,
    );
  void release();
  if (pending) void pending.then(release, release);
}

/**
 * The waiting form for buyer doors (checkout, request, trial): retries the
 * atomic batch inside the request-path budget, then throws SlotLockError
 * naming the first held atom. Past `config.deadlineAt` it makes no Redis call
 * and starts no wait: out of time is the same SlotLockError.
 */
export async function lockSlotBatch(
  entries: readonly SlotBatchEntry[],
  ttlMs: number = DEFAULT_LOCK_TTL,
  config: LockRetryConfig = INTERVAL_RETRY_CONFIG,
): Promise<SlotBatchGrant> {
  const outOfTime = (waitMs = 0) =>
    config.deadlineAt !== undefined && Date.now() + waitMs >= config.deadlineAt;
  let heldKeys: string[] = [];
  let attempts = 0;
  for (let attempt = 0; attempt <= config.retryCount; attempt++) {
    if (outOfTime()) break;
    attempts = attempt + 1;
    const outcome = await tryLockSlotBatch(entries, ttlMs, config);
    if (outcome.ok) return outcome.grant;
    // An attempt that ran out of time names no atom; keep the last one known.
    if (outcome.heldKeys.length > 0) heldKeys = outcome.heldKeys;
    if (attempt < config.retryCount) {
      const delay = calculateRetryDelay(attempt, config);
      if (outOfTime(delay)) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  reportLockContention("slot-interval", {
    heldKeys: heldKeys.length,
    attempts,
  });
  const held = parseSlotKey(heldKeys[0] ?? "");
  throw new SlotLockError(
    held?.expertProfileId ?? entries[0]?.expertProfileId ?? "unknown",
    held?.startsAt.toISOString() ?? String(entries[0]?.startsAt),
    60,
  );
}

export async function lockSlotInterval(
  expertProfileId: string,
  startsAt: Date | string,
  endsAt: Date | string,
  ttl: number = DEFAULT_LOCK_TTL,
): Promise<SlotBatchGrant> {
  return lockSlotBatch([{ expertProfileId, startsAt, endsAt }], ttl);
}

/** Compare-value DEL of every key in one call; never throws. */
export async function unlockSlotInterval(grant: SlotBatchGrant): Promise<void> {
  const [first] = grant;
  if (!first) return;
  try {
    await evalWithTimeout(
      first.client,
      SLOT_BATCH_RELEASE_SCRIPT,
      grant.map((lock) => lock.key),
      [first.value],
    );
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        event: "lock_release_error",
        context: "slot-batch",
        keys: grant.length,
        error: getErrorMessage(error),
        timestamp: new Date().toISOString(),
      }),
    );
  }
}

/** Re-arm every key to a fresh TTL in one call; false when any key is no longer ours. */
export async function extendSlotInterval(
  grant: SlotBatchGrant,
  additionalTtl: number,
): Promise<boolean> {
  const [first] = grant;
  if (!first) return true;
  try {
    const result = await evalWithTimeout(
      first.client,
      SLOT_BATCH_RENEW_SCRIPT,
      grant.map((lock) => lock.key),
      [first.value, String(additionalTtl)],
    );
    if (result === 1) return true;
    reportLockContention("slot-batch-lost", { keys: grant.length });
    return false;
  } catch (error: unknown) {
    console.error(
      JSON.stringify({
        event: "lock_extension_error",
        context: "slot-batch",
        error: getErrorMessage(error),
        timestamp: new Date().toISOString(),
      }),
    );
    return false;
  }
}

export async function lockSlotBooking(
  expertProfileId: string,
  startsAt: string,
  endsAt: string,
  ttl: number = DEFAULT_LOCK_TTL,
): Promise<ApprovalLock[]> {
  return lockSlotInterval(expertProfileId, startsAt, endsAt, ttl);
}

export async function unlockSlotBooking(locks: ApprovalLock[]): Promise<void> {
  await unlockSlotInterval(locks);
}

// ============================================================================
// Public API - Event Checkout, Appointment, Auto-Allocate & Learner Locks
// ============================================================================

/** The key keeps the old spelling of MENTORSHIP, so an old and a new build contend on one mutex. */
export function eventCheckoutKey(
  appointmentType: string,
  eventOrPlanId: string,
): string {
  const segment =
    appointmentType === "MENTORSHIP" ? "SUBSCRIPTION" : appointmentType;
  return `event-checkout:${segment}:${eventOrPlanId}`;
}

export async function lockEventCheckout(
  appointmentType: string,
  eventOrPlanId: string,
  ttl: number = DEFAULT_LOCK_TTL,
  retryConfig: LockRetryConfig = REQUEST_PATH_RETRY_CONFIG,
): Promise<ApprovalLock> {
  const key = eventCheckoutKey(appointmentType, eventOrPlanId);
  try {
    // The context is the atom family that tags contention telemetry.
    return await acquireGuarded(key, ttl, "event-checkout", retryConfig);
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) {
      throw new EventCheckoutLockUnavailableError(appointmentType);
    }
    throw new EventCheckoutBusyError(appointmentType);
  }
}

export async function unlockEventCheckout(lock: ApprovalLock): Promise<void> {
  await releaseLock(lock);
}

/** Outlives one lifecycle transaction (30 s) plus its maxWait, with margin. */
export const EVENT_LIFECYCLE_LOCK_TTL_MS = 75_000;

/**
 * Run `fn` under the event's checkout key, the outermost booking tier (event →
 * appointment → … → slot batch). A null key runs `fn` unlocked: a 1:1 booking
 * has no event key. `renew` re-arms the key; call it at the top of every
 * Serializable attempt so a retry chain never outlives it. A door that takes
 * the appointment under it passes one `requestLockBudget()` to both tiers.
 */
export async function withEventCheckoutLock<T>(
  key: { appointmentType: string; eventId: string } | null,
  fn: (renew: () => Promise<void>) => Promise<T>,
  retryConfig: LockRetryConfig = REQUEST_PATH_RETRY_CONFIG,
): Promise<T> {
  if (!key) return fn(() => Promise.resolve());
  let lock: ApprovalLock;
  try {
    lock = await lockEventCheckout(
      key.appointmentType,
      key.eventId,
      EVENT_LIFECYCLE_LOCK_TTL_MS,
      retryConfig,
    );
  } catch (error) {
    if (error instanceof EventCheckoutBusyError) {
      throw new EventCheckoutBusyError(key.appointmentType, "host");
    }
    throw error;
  }
  const renew = async () => {
    if (!(await extendLock(lock, EVENT_LIFECYCLE_LOCK_TTL_MS))) {
      throw new EventCheckoutBusyError(key.appointmentType, "host");
    }
  };
  try {
    return await fn(renew);
  } finally {
    await unlockEventCheckout(lock);
  }
}

export const APPOINTMENT_LOCK_TTL_MS = 75_000;

export class AppointmentBusyError extends Error {
  readonly httpStatus = 423 as const;
  readonly code = "APPOINTMENT_BUSY" as const;
  constructor(readonly appointmentId: string) {
    super("This appointment is being updated. Please try again in a moment.");
    this.name = "AppointmentBusyError";
  }
}

export async function lockAppointment(
  appointmentId: string,
  ttl: number = APPOINTMENT_LOCK_TTL_MS,
  retryConfig: LockRetryConfig = REQUEST_PATH_RETRY_CONFIG,
): Promise<ApprovalLock> {
  const key = `appointment-lock:${appointmentId}`;
  try {
    return await acquireGuarded(key, ttl, "appointment", retryConfig);
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new AppointmentBusyError(appointmentId);
  }
}

export async function unlockAppointment(lock: ApprovalLock): Promise<void> {
  await releaseLock(lock);
}

export async function withAppointmentLock<T>(
  appointmentId: string,
  /** Receives the grant so a retry-loop body can re-grant it per attempt. */
  fn: (lock: ApprovalLock) => Promise<T>,
  retryConfig: LockRetryConfig = REQUEST_PATH_RETRY_CONFIG,
): Promise<T> {
  const lock = await lockAppointment(
    appointmentId,
    APPOINTMENT_LOCK_TTL_MS,
    retryConfig,
  );
  try {
    return await fn(lock);
  } finally {
    await unlockAppointment(lock);
  }
}

/**
 * The event and appointment tiers of one lifecycle door, sharing one request
 * deadline: the outermost tier mints it when the door starts acquiring, and
 * the appointment tier under it waits only for what is left. A door with no
 * event tier gets a fresh deadline for its appointment tier. A budgeted door
 * passes `until` (ms epoch), which ends every tier's wait no later.
 */
export function requestLockTiers(until?: number): {
  withEventCheckoutLock: <T>(
    key: { appointmentType: string; eventId: string } | null,
    fn: (renew: () => Promise<void>) => Promise<T>,
  ) => Promise<T>;
  withAppointmentLock: <T>(
    appointmentId: string,
    fn: (lock: ApprovalLock) => Promise<T>,
  ) => Promise<T>;
} {
  let budget: LockRetryConfig | null = null;
  return {
    withEventCheckoutLock: (key, fn) => {
      budget = requestLockBudget(until);
      return withEventCheckoutLock(key, fn, budget);
    },
    withAppointmentLock: (appointmentId, fn) =>
      withAppointmentLock(
        appointmentId,
        fn,
        budget ?? requestLockBudget(until),
      ),
  };
}

/** The appointment lock's grant lapsed or passed to another writer mid-operation. */
export class LockLostError extends Refusal {
  constructor(key: string) {
    super({
      code: "LOCK_LOST",
      httpStatus: 409,
      userMessage:
        "This booking was being changed somewhere else while we saved. Nothing was changed; please try again.",
      devMessage: `lock lost before renewal: ${key}`,
    });
    this.name = "LockLostError";
  }
}

/**
 * Re-grant the appointment lock for one more attempt; retry loops wrapped in
 * this lock outlive its TTL. Throws {@link LockLostError} (409) when a held
 * grant is no longer ours, so the attempt never runs unserialised; no lock
 * held means nothing to renew.
 */
export async function renewAppointmentLock(
  lock: ApprovalLock | null | undefined,
  ttl: number = APPOINTMENT_LOCK_TTL_MS,
): Promise<void> {
  if (!lock) return;
  if (!(await extendLock(lock, ttl))) throw new LockLostError(lock.key);
}

/** Another allocation for the same expert holds the expert tier right now. */
export class AutoAllocateBusyError extends Error {
  readonly httpStatus = 409 as const;
  readonly retryAfterSeconds = 5;
  readonly code = "AUTO_ALLOCATE_BUSY" as const;
  constructor() {
    super(
      "Another change to this expert's calendar is in progress. Please try again in a moment.",
    );
    this.name = "AutoAllocateBusyError";
  }
}

export async function lockAutoAllocate(
  expertProfileId: string,
  ttl: number,
  retryConfig: LockRetryConfig = ALLOCATOR_LOCK_RETRY_CONFIG,
): Promise<ApprovalLock> {
  const key = `auto-allocate:${expertProfileId}`;
  try {
    return await acquireGuarded(key, ttl, "auto-allocate", retryConfig);
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new AutoAllocateBusyError();
  }
}

export async function unlockAutoAllocate(lock: ApprovalLock): Promise<void> {
  await releaseLock(lock);
}

export class RequestCapBusyError extends Error {
  readonly httpStatus = 409 as const;
  readonly retryAfterSeconds = 5;
  readonly code = "REQUEST_CAP_BUSY" as const;
  constructor() {
    super(
      "Another request to this expert is being sent right now. Please try again in a moment.",
    );
    this.name = "RequestCapBusyError";
  }
}

/** One request attempt plus slack; the door renews it before its write. */
const REQUEST_CAP_TTL_MS = 60_000;

/** One expert's open-request cap: held across its count and the request insert. */
export async function lockRequestCap(
  expertProfileId: string,
  ttl: number = REQUEST_CAP_TTL_MS,
  retryConfig: LockRetryConfig = REQUEST_PATH_RETRY_CONFIG,
): Promise<ApprovalLock> {
  const key = `request-cap:${expertProfileId}`;
  try {
    return await acquireGuarded(key, ttl, "request-cap", retryConfig);
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new RequestCapBusyError();
  }
}

export async function unlockRequestCap(lock: ApprovalLock): Promise<void> {
  await releaseLock(lock);
}

/**
 * Re-arm the cap lease ahead of the write, outside its transaction. A lease
 * that is no longer ours answers the cap's busy 409, so no count runs uncovered.
 */
export async function renewRequestCap(
  lock: ApprovalLock,
  ttl: number = REQUEST_CAP_TTL_MS,
): Promise<void> {
  if (!(await extendLock(lock, ttl))) throw new RequestCapBusyError();
}

/** One booking attempt plus slack; a writer renews it before each attempt it makes. */
export const LEARNER_LOCK_TTL_MS = 60_000;

export async function lockLearnerBooking(
  learnerUserId: string,
  ttl: number = LEARNER_LOCK_TTL_MS,
  retryConfig: LockRetryConfig = REQUEST_PATH_RETRY_CONFIG,
): Promise<ApprovalLock> {
  const key = `learner-booking:${learnerUserId}`;
  try {
    return await acquireGuarded(key, ttl, "learner-booking", retryConfig);
  } catch (error) {
    if (error instanceof BookingLockUnavailableError) throw error;
    throw new LearnerBookingBusyError();
  }
}

export async function unlockLearnerBooking(lock: ApprovalLock): Promise<void> {
  await releaseLock(lock);
}

/**
 * Re-arm the learner key ahead of a write attempt, outside its transaction.
 * A grant that is no longer ours answers the key's busy 409, so the attempt
 * never writes unserialised.
 */
export async function renewLearnerBooking(
  lock: ApprovalLock | null | undefined,
  ttl: number = LEARNER_LOCK_TTL_MS,
): Promise<void> {
  if (!lock) return;
  if (!(await extendLock(lock, ttl))) throw new LearnerBookingBusyError();
}

/** Code-unit string order (never locale-aware): one lock order on every host. */
export function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}
