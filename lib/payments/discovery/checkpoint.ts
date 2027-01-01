import { z } from "zod";
import { readJobCheckpoint } from "@/lib/cron/with-cron-lock";
import { GatewayCurrencyError } from "@/lib/payments/validation/currency-guards";

/** The bound that ended a discovery pass before the end of its list. */
export interface DiscoveryStoppedShort {
  bound: "pages" | "deadline";
  /** Pages handled in full before the bound. */
  pagesHandled: number;
}

/** A pass cut on this many runs in a row raises its standing finding. */
export const CUT_RUNS_BEFORE_FINDING = 2;

/** A remembered deferral is handed over again only this long after its last try. */
export const DEFERRED_RETRY_SECONDS = 6 * 60 * 60;
/** How long a deferral is kept: the webhook sweep gives a deferred event up after the same 168 hours. */
export const DEFERRED_KEEP_SECONDS = 7 * 24 * 60 * 60;
/** The most deferrals a pass remembers in its checkpoint. */
export const MAX_REMEMBERED_DEFERRALS = 100;
/** A hand-over that has thrown this many times is not started again while it is remembered. */
export const MAX_HANDOVER_FAILURES = 3;

/**
 * What every remembered id carries: when it was last tried, whether it has
 * never been handed over, and how many of its hand-overs threw.
 */
export const rememberedEntryShape = {
  id: z.string(),
  triedAt: z.number().int(),
  untried: z.boolean().optional(),
  failures: z.number().int().positive().optional(),
};
interface Remembered {
  triedAt: number;
  untried?: boolean;
  failures?: number;
}

/** True once a remembered id's hand-over has thrown as often as a pass tries it, or was refused for good. */
export function givenUp(entry: Remembered | undefined): boolean {
  return (entry?.failures ?? 0) >= MAX_HANDOVER_FAILURES;
}

/**
 * Remembers a hand-over that threw `error`, due again when it is next met, so
 * the walk moves on: "retry" while tries are left, "given-up" at the last one
 * or at once for a refused currency, "no-room" when the id could not be
 * remembered.
 */
export function rememberFailure<T extends Remembered>(
  remembered: Map<string, T>,
  id: string,
  entry: T,
  nowSeconds: number,
  error: unknown,
  capacity: number = MAX_REMEMBERED_DEFERRALS,
): "retry" | "given-up" | "no-room" {
  const prior = remembered.get(id);
  if (!prior && remembered.size >= capacity) return "no-room";
  const failed = {
    ...entry,
    triedAt: nowSeconds - DEFERRED_RETRY_SECONDS,
    failures:
      error instanceof GatewayCurrencyError
        ? MAX_HANDOVER_FAILURES
        : (prior?.failures ?? 0) + 1,
  };
  remembered.set(id, failed);
  return givenUp(failed) ? "given-up" : "retry";
}

/** Once this many hand-overs of a run have cost a gateway read and ended deferred, no further one starts. */
export const GATEWAY_READ_DEFERRALS_PER_RUN = 5;

/** While the memory is full, the run's turns kept for ids outside it. */
export const TURNS_KEPT_FOR_NEWCOMERS = 1;

/**
 * Whether a hand-over that costs a gateway read may start now. "wait": the
 * handler deferred it within the retry time. "later": the run's bound of
 * deferrals is spent. "outranked": the turns the run has left are kept for
 * ids that have waited longer (one never handed over before any retry, then
 * the oldest try first). Both are remembered as `due` and tried when a later
 * run reaches them. While the memory is full, {@link TURNS_KEPT_FOR_NEWCOMERS}
 * turn a run is for an id outside it, which can't be remembered and would
 * otherwise take every turn of every run; "untried": that turn is spent and the
 * rest are kept for remembered ids that are due. Only "wait" is a handler's deferral; the caller reports the
 * other three as not attempted.
 */
export function gatewayReadTurn<T extends Remembered>(
  remembered: Map<string, T>,
  id: string,
  due: T,
  nowSeconds: number,
  /** The run's deferred gateway reads, and how many were of ids a full memory could not keep. */
  deferred: { all: number; newcomers: number },
  capacity: number = MAX_REMEMBERED_DEFERRALS,
): "try" | "wait" | "later" | "outranked" | "untried" {
  const prior = remembered.get(id);
  if (prior && nowSeconds - prior.triedAt < DEFERRED_RETRY_SECONDS) {
    return "wait";
  }
  const full = remembered.size >= capacity;
  const turnsLeft = GATEWAY_READ_DEFERRALS_PER_RUN - deferred.all;
  const kept = full
    ? Math.max(0, TURNS_KEPT_FOR_NEWCOMERS - deferred.newcomers)
    : 0;
  if (!prior && full) {
    const due = [...remembered.values()].filter(
      (other) =>
        !givenUp(other) && nowSeconds - other.triedAt >= DEFERRED_RETRY_SECONDS,
    ).length;
    return turnsLeft > 0 && (kept > 0 || due < turnsLeft) ? "try" : "untried";
  }
  const mine = prior ?? due;
  let ahead = 0;
  for (const [otherId, other] of remembered) {
    if (otherId === id || givenUp(other)) continue;
    if (nowSeconds - other.triedAt < DEFERRED_RETRY_SECONDS) continue;
    const otherUntried = Boolean(other.untried);
    const sooner =
      otherUntried === Boolean(mine.untried)
        ? other.triedAt < mine.triedAt
        : otherUntried;
    if (sooner) ahead++;
  }
  const ownTurns = turnsLeft - kept;
  if (ahead < ownTurns) return "try";
  if (!prior) remembered.set(id, due);
  return ownTurns > 0 ? "outranked" : "later";
}

/** The ids a run never handed over, by what stopped each. */
export interface NotAttempted {
  overRunBound: string[];
  outranked: string[];
  untried: string[];
}

/** The standing finding for hand-overs a run never started: its ids, and its text by what stopped each. */
export function notAttemptedFinding(
  pass: "Refund" | "Dispute",
  { overRunBound, outranked, untried }: NotAttempted,
): { ids: string[]; message: string } | null {
  const ids = [...overRunBound, ...outranked, ...untried];
  if (ids.length === 0) return null;
  const noun = pass === "Refund" ? "refund" : "dispute";
  return {
    ids,
    message: `${pass} discovery: ${ids.length} gateway ${noun}(s) with no payment row under their capture id were not handed over in this run, so the handler has not judged them: ${overRunBound.length} because ${GATEWAY_READ_DEFERRALS_PER_RUN} such hand-overs had already been deferred in the run, ${outranked.length} because the turns the run had left were kept for ids that have waited longer (a later run tries both kinds), ${untried.length} because ${MAX_REMEMBERED_DEFERRALS} deferred ${noun}s are already remembered (not tried until one of those leaves)`,
  };
}

/** The job's stored discovery position; null when none is stored or it no longer parses. */
export async function readDiscoveryState<T>(
  jobName: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const stored = await readJobCheckpoint(jobName);
  if (!stored) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
