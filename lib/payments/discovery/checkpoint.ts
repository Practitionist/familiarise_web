import { z } from "zod";
import { readJobCheckpoint } from "@/lib/cron/with-cron-lock";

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

/** True once a remembered id's hand-over has thrown as often as a pass tries it. */
export function givenUp(entry: Remembered | undefined): boolean {
  return (entry?.failures ?? 0) >= MAX_HANDOVER_FAILURES;
}

/**
 * Remembers a hand-over that threw, due again when it is next met, so the walk
 * moves on: "retry" while tries are left, "given-up" at the last one, "no-room"
 * when the id could not be remembered.
 */
export function rememberFailure<T extends Remembered>(
  remembered: Map<string, T>,
  id: string,
  entry: T,
  nowSeconds: number,
): "retry" | "given-up" | "no-room" {
  const prior = remembered.get(id);
  if (!prior && remembered.size >= MAX_REMEMBERED_DEFERRALS) return "no-room";
  const failed = {
    ...entry,
    triedAt: nowSeconds - DEFERRED_RETRY_SECONDS,
    failures: (prior?.failures ?? 0) + 1,
  };
  remembered.set(id, failed);
  return givenUp(failed) ? "given-up" : "retry";
}

/** Once this many hand-overs of a run have cost a gateway read and ended deferred, no further one starts. */
export const GATEWAY_READ_DEFERRALS_PER_RUN = 5;

/**
 * Whether a hand-over that costs a gateway read may start now. "wait": the
 * handler deferred it within the retry time. "later": the run's bound of
 * deferrals is spent, so it is remembered as `due` and tried when a later run
 * reaches it. "untried": no room was left to remember it. Only "wait" is a
 * handler's deferral; the caller reports the other two as not attempted.
 * The turns a run has left go to the ids that have waited longest: one never
 * handed over before any retry, then the oldest try first.
 */
export function gatewayReadTurn<T extends Remembered>(
  remembered: Map<string, T>,
  id: string,
  due: T,
  nowSeconds: number,
  deferralsThisRun: number,
): "try" | "wait" | "later" | "untried" {
  const prior = remembered.get(id);
  if (prior && nowSeconds - prior.triedAt < DEFERRED_RETRY_SECONDS) {
    return "wait";
  }
  if (!prior && remembered.size >= MAX_REMEMBERED_DEFERRALS) return "untried";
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
  if (ahead < GATEWAY_READ_DEFERRALS_PER_RUN - deferralsThisRun) return "try";
  if (!prior) remembered.set(id, due);
  return "later";
}

/** The standing-finding text for hand-overs a run never started, by the bound that stopped each. */
export function notAttemptedMessage(
  pass: "Refund" | "Dispute",
  overRunBound: number,
  noRoom: number,
): string {
  const noun = pass === "Refund" ? "refund" : "dispute";
  return `${pass} discovery: ${overRunBound + noRoom} gateway ${noun}(s) with no payment row under their capture id were not handed over in this run, so the handler has not judged them: ${overRunBound} because ${GATEWAY_READ_DEFERRALS_PER_RUN} such hand-overs had already been deferred in the run (a later run tries them), ${noRoom} because ${MAX_REMEMBERED_DEFERRALS} deferred ${noun}s are already remembered (not tried until one of those leaves)`;
}

/** The job's stored discovery position; null when none is stored or it no longer parses. */
export async function readDiscoveryState<T>(
  jobName: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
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
