/**
 * Refund discovery: lists the refunds the gateway created since the job's
 * checkpoint and hands each one the database does not hold to the refund
 * webhook's own handler. It crosses the vendor boundary: only the gateway knows
 * of a refund made in its dashboard or one whose webhook never arrived.
 */

import { RefundStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import type { ConfigSkip } from "@/lib/cron/config-skip";
import {
  fetchRazorpayRefundEntity,
  getRazorpayClient,
  listRazorpayRefundsCreatedBetween,
  withRazorpaySdkTimeout,
} from "@/lib/payments/core/razorpay";
import { collectionsAreLive } from "@/lib/payments/core/razorpay-key-mode";
import { mapGatewayRefundStatus } from "@/lib/payments/refund-status";
import {
  errorMessageOf,
  reportSentryMessage,
} from "@/lib/observability/report";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import type { RazorpayListedRefund } from "@/schemas/webhooks/razorpay";
import {
  CUT_RUNS_BEFORE_FINDING,
  DEFERRED_KEEP_SECONDS,
  DEFERRED_RETRY_SECONDS,
  gatewayReadTurn,
  givenUp,
  MAX_HANDOVER_FAILURES,
  MAX_REMEMBERED_DEFERRALS,
  rememberedEntryShape,
  rememberFailure,
  notAttemptedFinding,
  readDiscoveryState,
  type DiscoveryStoppedShort,
  type NotAttempted,
} from "./checkpoint";

/** The lock name of the job that runs this pass; its run rows keep the position. */
const REFUND_DISCOVERY_JOB = "reconcile-pending-refunds";

/** The gateway's largest page. */
const PAGE_SIZE = 100;
const MAX_PAGES_PER_RUN = 3;
/**
 * Each window starts this far behind the last one's end, so a refund the list
 * did not show yet, or one whose capture was recorded late, is read again.
 */
const OVERLAP_SECONDS = 24 * 60 * 60;
const FIRST_LOOKBACK_SECONDS = 7 * 24 * 60 * 60;
/**
 * A refund pending at the gateway with no Refund row is kept this long from its
 * creation: a bank can take longer than the 7 days the listing is held open.
 */
const PENDING_KEEP_SECONDS = 30 * 24 * 60 * 60;
/** Pending refunds are counted against this bound of their own, never against the deferrals' room. */
const MAX_REMEMBERED_PENDING = 25;
/** Remembered pending refunds read by id in one run. */
const PENDING_READS_PER_RUN = 5;

/**
 * `since` is the end of the last window read to its last page. `window` is one
 * still being paged: its bounds stay fixed so `skip` keeps its meaning across
 * runs. `cutRuns` counts runs in a row that a bound ended. `deferred` are
 * refunds the handler deferred, whose hand-over threw, or that are `pending`
 * at the gateway with no Refund row, with when the gateway created each and
 * when it was last tried: the next window opens no later than the oldest of
 * them still being tried. A pending one stops holding the window at 7 days and
 * is read by id from then on.
 */
const stateSchema = z.object({
  since: z.number().int().positive().nullable(),
  window: z
    .object({
      from: z.number().int().nonnegative(),
      to: z.number().int().positive(),
      skip: z.number().int().nonnegative(),
    })
    .nullable(),
  cutRuns: z.number().int().nonnegative(),
  deferred: z
    .array(
      z.object({
        ...rememberedEntryShape,
        createdAt: z.number().int().positive(),
        pending: z.boolean().optional(),
        /** A pending entry the list has since shown settled, still to be handed over. */
        settled: z.boolean().optional(),
      }),
    )
    .max(MAX_REMEMBERED_DEFERRALS + MAX_REMEMBERED_PENDING)
    .default([]),
});
type DiscoveryState = z.infer<typeof stateSchema>;

/** `payments.fetch`, read only for the order and whether the payment was captured. */
const listedRefundPaymentSchema = z
  .object({
    order_id: z.string().nullable().optional(),
    captured: z.boolean().optional(),
  })
  .passthrough();

export interface RefundDiscoveryRun {
  /** Set when the pass did not run. */
  skipped?: ConfigSkip;
  /** Refunds the gateway returned in this run. */
  listed: number;
  /** Refunds that have a row now and had none before the hand-over. */
  imported: number;
  alreadyKnown: number;
  /** Refunds the handler deferred in this run: no payment, top-up or invoice holds their payment, or its capture is not recorded. */
  unknownPayment: number;
  /** Remembered and passed over with no hand-over: deferred by the handler or still pending within the retry time, or met after the run's bound on gateway reads was spent. */
  waiting: number;
  /** Refunds no longer retried: 7 days old (30 when pending), a hand-over that threw its last allowed time, or met when no more could be remembered. */
  notHeld: number;
  /** Remembered pending refunds read by id in this run. */
  polled: number;
  /** Refunds the gateway lists as failed; never handed over, so this pass fails nothing. */
  gatewayFailed: number;
  /** Refunds the handler took without writing a Refund row: a top-up or invoice refund, or one it refused. */
  noRefundRow: number;
  errors: string[];
  stoppedShort: DiscoveryStoppedShort | null;
  /** The position the next run resumes from; absent when the pass did not run. */
  checkpoint?: string;
}

type HandOver = "imported" | "unknown-payment" | "no-refund-row";

/** Why a refund is no longer retried, as the not-held finding groups its ids. */
const NOT_HELD_GROUPS = {
  deferred: "Deferred by the handler",
  untried: "Never handed over",
  failed: "Hand-over kept failing",
  pending: "Still pending at the gateway with no Refund row",
  pendingNoRoom: `Pending with no Refund row while ${MAX_REMEMBERED_PENDING} such refunds are already remembered`,
} as const;
type NotHeld = { id: string; kind: keyof typeof NOT_HELD_GROUPS };

/** The heading an expired remembered refund is reported under. */
function expiredKind(entry: {
  failures?: number;
  untried?: boolean;
  pending?: boolean;
  settled?: boolean;
}): NotHeld["kind"] {
  if (entry.failures) return "failed";
  if (entry.untried) return "untried";
  // Seen settled, so what kept it from being booked was the handler.
  if (entry.settled) return "deferred";
  if (entry.pending) return "pending";
  return "deferred";
}

/**
 * Hands one listed refund to the webhook's handler with what its event would
 * have carried. `localOrderId` is the order of the payment row that holds the
 * refunded capture id; without one the gateway is read for it. A read that
 * fails goes in `errors` and the hand-over proceeds on the capture id alone,
 * as the webhook's does.
 */
async function handOver(
  listed: RazorpayListedRefund,
  localOrderId: string | undefined,
  errors: string[],
): Promise<HandOver> {
  let orderId = localOrderId ?? listed.payment_id;
  let captured: boolean | undefined;
  const client = localOrderId ? null : getRazorpayClient();
  if (client) {
    try {
      const fetched = listedRefundPaymentSchema.parse(
        await withRazorpaySdkTimeout("payments.fetch", () =>
          client.payments.fetch(listed.payment_id),
        ),
      );
      if (fetched.order_id) orderId = fetched.order_id;
      captured = fetched.captured;
    } catch (error) {
      errors.push(`Refund ${listed.id} payment read: ${errorMessageOf(error)}`);
    }
  }

  const { handleRefundCreated, DeferSignal } =
    await import("@/app/api/webhooks/utils");
  const result = await handleRefundCreated(
    listed.id,
    orderId,
    listed.amount,
    listed.currency,
    listed.status,
    listed.payment_id,
    listed.notes,
    captured,
  );
  if (result instanceof DeferSignal) return "unknown-payment";
  const row = await prisma.refund.findUnique({
    where: { refundId: listed.id },
    select: { id: true },
  });
  return row ? "imported" : "no-refund-row";
}

/**
 * The page's refunds that already have a row, the order of each payment row that holds a listed capture id, and
 * the parked captures' refunds still pending.
 */
async function readPageRows(page: RazorpayListedRefund[]) {
  const known = new Set(
    (
      await prisma.refund.findMany({
        where: { refundId: { in: page.map((refund) => refund.id) } },
        select: { refundId: true },
      })
    ).map((row) => row.refundId),
  );
  const unseen = page.filter((refund) => !known.has(refund.id));
  const localOrders = new Map(
    unseen.length === 0
      ? []
      : (
          await prisma.payment.findMany({
            where: {
              gatewayPaymentId: { in: unseen.map((r) => r.payment_id) },
            },
            select: { gatewayPaymentId: true, paymentIntent: true },
          })
        ).map((row) => [row.gatewayPaymentId, row.paymentIntent]),
  );
  // A parked capture's refund still pending has no Refund row; its failure is handed over to reopen the capture.
  const parkedPending = new Set(
    (
      await prisma.parkedCaptureRefund.findMany({
        where: {
          gatewayRefundId: { in: page.map((refund) => refund.id) },
          status: RefundStatus.PENDING,
        },
        select: { gatewayRefundId: true },
      })
    ).map((row) => row.gatewayRefundId),
  );
  return { known, localOrders, parkedPending };
}

type RememberedRefund = Omit<DiscoveryState["deferred"][number], "id">;

/** What one run gathers across its pages. */
interface RefundPass {
  run: RefundDiscoveryRun;
  nowSeconds: number;
  remembered: Map<string, RememberedRefund>;
  unknownPayment: string[];
  waiting: string[];
  notAttempted: NotAttempted;
  notHeld: NotHeld[];
  gatewayReadDeferrals: { all: number; newcomers: number };
  pendingWaits: number;
  /** Remembered pending refunds this run's listing window does not reach; they are read by id. */
  byId: Map<string, RememberedRefund>;
}

function pendingIn(entries: Map<string, RememberedRefund>): number {
  let count = 0;
  for (const entry of entries.values()) if (entry.pending) count++;
  return count;
}

/** The deferrals' room in the listed entries: the pending ones among them do not use it up. */
function deferralCapacity(pass: RefundPass): number {
  return MAX_REMEMBERED_DEFERRALS + pendingIn(pass.remembered);
}

/**
 * Remembers `entry` when the id is already remembered as that kind (pending or
 * not) or the kind has room left. False otherwise, and then the id is not
 * remembered at all, so each kind keeps to its own bound.
 */
function rememberRefund(
  pass: RefundPass,
  id: string,
  entry: RememberedRefund,
): boolean {
  const { remembered } = pass;
  const prior = remembered.get(id);
  const sameKind =
    prior !== undefined && Boolean(prior.pending) === Boolean(entry.pending);
  if (!sameKind) {
    const full = entry.pending
      ? pendingIn(remembered) + pass.byId.size >= MAX_REMEMBERED_PENDING
      : remembered.size >= deferralCapacity(pass);
    if (full) {
      remembered.delete(id);
      return false;
    }
  }
  remembered.set(id, entry);
  return true;
}

/** True when a refund whose hand-over costs a gateway read gets no turn in this run; counts and remembers why. */
function withoutGatewayReadTurn(
  pass: RefundPass,
  listed: RazorpayListedRefund,
): boolean {
  const { remembered, nowSeconds } = pass;
  // A remembered pending refund the list first shows settled is due at once: its booking does not
  // wait out the retry time. The mark is kept until the handler has taken it.
  const prior = remembered.get(listed.id);
  if (prior?.pending) {
    const { settled: _wasSettled, ...unmarked } = prior;
    const settledNow =
      mapGatewayRefundStatus(listed.status) !== RefundStatus.PENDING;
    remembered.set(
      listed.id,
      settledNow
        ? {
            ...unmarked,
            triedAt: prior.settled
              ? prior.triedAt
              : Math.min(prior.triedAt, nowSeconds - DEFERRED_RETRY_SECONDS),
            settled: true,
          }
        : unmarked,
    );
  }
  const turn = gatewayReadTurn(
    remembered,
    listed.id,
    {
      createdAt: listed.created_at,
      triedAt: nowSeconds - DEFERRED_RETRY_SECONDS,
      untried: true,
    },
    nowSeconds,
    pass.gatewayReadDeferrals,
    deferralCapacity(pass),
  );
  if (turn === "try") return false;
  if (turn === "untried") pass.notAttempted.untried.push(listed.id);
  else if (turn === "later") pass.notAttempted.overRunBound.push(listed.id);
  else if (turn === "outranked") pass.notAttempted.outranked.push(listed.id);
  else if (remembered.get(listed.id)?.pending) pass.pendingWaits++;
  else pass.waiting.push(listed.id);
  return true;
}

/** True when the refund needs no hand-over in this run; counts and remembers why. */
function passOverRefund(
  pass: RefundPass,
  listed: RazorpayListedRefund,
  known: boolean,
  localOrderId: string | undefined,
  /** It fails a parked capture's pending refund, which only this hand-over can settle once its event is lost. */
  failsParkedRefund = false,
): boolean {
  const { run, remembered } = pass;
  // Listed after all: the entry follows the listing again.
  const parked = pass.byId.get(listed.id);
  if (parked) {
    pass.byId.delete(listed.id);
    remembered.set(listed.id, parked);
  }
  if (known) {
    run.alreadyKnown++;
    remembered.delete(listed.id);
    return true;
  }
  if (
    mapGatewayRefundStatus(listed.status) === RefundStatus.FAILED &&
    !failsParkedRefund
  ) {
    run.gatewayFailed++;
    remembered.delete(listed.id);
    return true;
  }
  if (givenUp(remembered.get(listed.id))) {
    pass.notHeld.push({ id: listed.id, kind: "failed" });
    return true;
  }
  return localOrderId === undefined && withoutGatewayReadTurn(pass, listed);
}

/** Hands one refund to the webhook's handler and counts the outcome; a throw is remembered, never rethrown. */
async function handOverRefund(
  pass: RefundPass,
  listed: RazorpayListedRefund,
  localOrderId: string | undefined,
): Promise<void> {
  const { run, remembered, nowSeconds } = pass;
  const tried = { createdAt: listed.created_at, triedAt: nowSeconds };
  try {
    const outcome = await handOver(listed, localOrderId, run.errors);
    if (outcome === "unknown-payment") {
      pass.unknownPayment.push(listed.id);
      const readGateway = localOrderId === undefined;
      if (readGateway) pass.gatewayReadDeferrals.all++;
      // A remembered pending refund stays one, so the read by id still reaches it once the listing does not.
      const deferred = remembered.get(listed.id)?.pending
        ? {
            ...tried,
            pending: true,
            ...(mapGatewayRefundStatus(listed.status) === RefundStatus.PENDING
              ? {}
              : { settled: true }),
          }
        : tried;
      if (!rememberRefund(pass, listed.id, deferred)) {
        pass.notHeld.push({ id: listed.id, kind: "deferred" });
        if (readGateway) pass.gatewayReadDeferrals.newcomers++;
      }
      return;
    }
    if (outcome === "imported") run.imported++;
    else run.noRefundRow++;
    // Nothing polls a refund that is pending with no Refund row, so it is listed again until the gateway settles it.
    if (
      outcome === "imported" ||
      mapGatewayRefundStatus(listed.status) !== RefundStatus.PENDING
    ) {
      remembered.delete(listed.id);
    } else if (!rememberRefund(pass, listed.id, { ...tried, pending: true })) {
      pass.notHeld.push({ id: listed.id, kind: "pendingNoRoom" });
    }
  } catch (error) {
    run.errors.push(`Refund ${listed.id}: ${errorMessageOf(error)}`);
    // It has been handed over now; whether it is pending or seen settled still stands.
    const { untried: _wasUntried, ...prior } = remembered.get(listed.id) ?? {};
    const kept = rememberFailure(
      remembered,
      listed.id,
      { ...prior, ...tried },
      nowSeconds,
      error,
      deferralCapacity(pass),
    );
    if (kept !== "retry") pass.notHeld.push({ id: listed.id, kind: "failed" });
  }
}

/** What a read by id found for a remembered pending refund: still pending, failed, or settled and handed over. */
async function applyPendingRead(
  pass: RefundPass,
  entry: RememberedRefund,
  refund: RazorpayListedRefund,
): Promise<void> {
  const { run, byId } = pass;
  const status = mapGatewayRefundStatus(refund.status);
  if (status === RefundStatus.FAILED) {
    byId.delete(refund.id);
    const { localOrders, parkedPending } = await readPageRows([refund]);
    if (parkedPending.has(refund.id)) {
      await handOverRefund(pass, refund, localOrders.get(refund.payment_id));
      return;
    }
    run.gatewayFailed++;
    return;
  }
  if (status === RefundStatus.PENDING) {
    const { settled: _wasSettled, ...unmarked } = entry;
    byId.set(refund.id, { ...unmarked, triedAt: pass.nowSeconds });
    return;
  }
  const { known, localOrders } = await readPageRows([refund]);
  byId.delete(refund.id);
  if (known.has(refund.id)) {
    run.alreadyKnown++;
    return;
  }
  // From here it is handed over like a listed refund, which keeps or forgets the entry.
  pass.remembered.set(refund.id, { ...entry, settled: true });
  await handOverRefund(pass, refund, localOrders.get(refund.payment_id));
}

/**
 * Reads by id the remembered pending refunds the listing no longer reaches:
 * the longest-waiting first, each at most once per retry time, a few a run.
 */
async function readPendingById(
  pass: RefundPass,
  outOfTime: () => boolean,
): Promise<void> {
  const { run, nowSeconds, byId } = pass;
  const due = [...byId]
    .filter(
      ([, entry]) =>
        !givenUp(entry) && nowSeconds - entry.triedAt >= DEFERRED_RETRY_SECONDS,
    )
    .sort(([, a], [, b]) => a.triedAt - b.triedAt)
    .slice(0, PENDING_READS_PER_RUN);
  for (const [id, entry] of due) {
    if (outOfTime()) return;
    run.polled++;
    try {
      await applyPendingRead(pass, entry, await fetchRazorpayRefundEntity(id));
    } catch (error) {
      // A read that fails proves nothing about the refund: it is read again after the retry time.
      run.errors.push(`Refund ${id} read: ${errorMessageOf(error)}`);
      byId.set(id, { ...entry, triedAt: nowSeconds });
    }
  }
}

/**
 * One listed page: "handled" when every refund on it was handed over or passed
 * over, `cutAfter` when the run's deadline stopped it after that many, "unread"
 * when its rows could not be read (the error is in the run's result).
 */
async function handleRefundPage(
  pass: RefundPass,
  page: RazorpayListedRefund[],
  outOfTime: () => boolean,
): Promise<"handled" | "unread" | { cutAfter: number }> {
  let rows: Awaited<ReturnType<typeof readPageRows>>;
  try {
    rows = await readPageRows(page);
  } catch (error) {
    pass.run.errors.push(`Refund lookup: ${errorMessageOf(error)}`);
    return "unread";
  }
  const { known, localOrders, parkedPending } = rows;
  for (const [done, listed] of page.entries()) {
    const localOrderId = localOrders.get(listed.payment_id);
    if (
      passOverRefund(
        pass,
        listed,
        known.has(listed.id),
        localOrderId,
        parkedPending.has(listed.id),
      )
    ) {
      continue;
    }
    if (outOfTime()) return { cutAfter: done };
    await handOverRefund(pass, listed, localOrderId);
  }
  return "handled";
}

/**
 * Forgets the remembered refunds past their time and names the ones to report:
 * a pending one 30 days after its creation, any other at the end of a window 7
 * days after its creation (`windowTo`; null while the window is still open).
 */
function expireRemembered(pass: RefundPass, windowTo: number | null): void {
  for (const entries of [pass.remembered, pass.byId]) {
    for (const [id, entry] of entries) {
      const expired = entry.pending
        ? entry.createdAt <= pass.nowSeconds - PENDING_KEEP_SECONDS
        : windowTo !== null &&
          entry.createdAt <= windowTo - DEFERRED_KEEP_SECONDS;
      if (!expired) continue;
      entries.delete(id);
      // One given up on was reported then.
      if (givenUp(entry)) continue;
      pass.notHeld.push({ id, kind: expiredKind(entry) });
    }
  }
}

/**
 * One bounded pass. The position moves past each refund handed over or passed
 * over as remembered (a deadline cut resumes at the one not started), and past
 * a window only at its last page. A refund the handler defers, or whose hand-over throws, is remembered
 * and holds the next window open back to its creation until it is imported, 7
 * days old, or has thrown as often as it is tried. A pending refund with no
 * Refund row is then read by id until the gateway settles it, for 30 days.
 */
export async function discoverGatewayRefunds(
  outOfTime: () => boolean,
  now: Date = new Date(),
): Promise<RefundDiscoveryRun> {
  const run: RefundDiscoveryRun = {
    listed: 0,
    imported: 0,
    alreadyKnown: 0,
    unknownPayment: 0,
    waiting: 0,
    notHeld: 0,
    polled: 0,
    gatewayFailed: 0,
    noRefundRow: 0,
    errors: [],
    stoppedShort: null,
  };
  if (!getRazorpayClient()) {
    return {
      ...run,
      skipped: "RAZORPAY_KEY_ID or RAZORPAY_SECRET not configured",
    };
  }

  const nowSeconds = Math.floor(now.getTime() / 1000);
  const state: DiscoveryState = (await readDiscoveryState(
    REFUND_DISCOVERY_JOB,
    stateSchema,
  )) ?? { since: null, window: null, cutRuns: 0, deferred: [] };
  // One second earlier, whether or not the gateway's `from` is inclusive. A pending refund holds the window for 7 days only.
  const oldestDeferred = Math.min(
    ...state.deferred
      .filter(
        (entry) =>
          !givenUp(entry) &&
          !(
            entry.pending &&
            entry.createdAt <= nowSeconds - DEFERRED_KEEP_SECONDS
          ),
      )
      .map((entry) => entry.createdAt - 1),
  );
  const window = state.window ?? {
    from: Math.min(
      state.since === null
        ? nowSeconds - FIRST_LOOKBACK_SECONDS
        : state.since - OVERLAP_SECONDS,
      oldestDeferred,
    ),
    to: nowSeconds,
    skip: 0,
  };

  const reachedByListing = (entry: RememberedRefund) =>
    !entry.pending || entry.createdAt >= window.from;
  const stored = state.deferred.map(
    ({ id, ...entry }): [string, RememberedRefund] => [id, entry],
  );
  const pass: RefundPass = {
    run,
    nowSeconds,
    remembered: new Map(stored.filter(([, e]) => reachedByListing(e))),
    byId: new Map(stored.filter(([, e]) => !reachedByListing(e))),
    unknownPayment: [],
    waiting: [],
    notAttempted: { overRunBound: [], outranked: [], untried: [] },
    notHeld: [],
    gatewayReadDeferrals: { all: 0, newcomers: 0 },
    pendingWaits: 0,
  };
  await readPendingById(pass, outOfTime);

  let skip = window.skip;
  let pagesHandled = 0;
  let windowDone = false;

  while (!windowDone) {
    if (outOfTime()) {
      run.stoppedShort = { bound: "deadline", pagesHandled };
      break;
    }
    if (pagesHandled >= MAX_PAGES_PER_RUN) {
      run.stoppedShort = { bound: "pages", pagesHandled };
      break;
    }
    let page: RazorpayListedRefund[];
    try {
      page = await listRazorpayRefundsCreatedBetween(
        { from: window.from, to: window.to },
        PAGE_SIZE,
        skip,
      );
    } catch (error) {
      run.errors.push(`Refund list: ${errorMessageOf(error)}`);
      break;
    }
    run.listed += page.length;

    const outcome = await handleRefundPage(pass, page, outOfTime);
    if (outcome === "unread") break;
    if (outcome !== "handled") {
      // The refunds before the cut are done, so the next run resumes at the one not started: a refund
      // handed over again on every listing cannot keep the run from the refunds behind it.
      skip += outcome.cutAfter;
      run.stoppedShort = { bound: "deadline", pagesHandled };
      break;
    }
    pagesHandled++;
    skip += page.length;
    windowDone = page.length < PAGE_SIZE;
  }

  expireRemembered(pass, windowDone ? window.to : null);
  const { unknownPayment, waiting, notAttempted, notHeld } = pass;
  run.unknownPayment = unknownPayment.length;
  run.waiting =
    waiting.length +
    notAttempted.overRunBound.length +
    notAttempted.outranked.length +
    pass.pendingWaits;
  run.notHeld = notHeld.length + notAttempted.untried.length;
  const deferred = [...pass.remembered, ...pass.byId].map(([id, entry]) => ({
    id,
    ...entry,
  }));
  const next: DiscoveryState = windowDone
    ? { since: window.to, window: null, cutRuns: 0, deferred }
    : {
        since: state.since,
        window: { ...window, skip },
        cutRuns: run.stoppedShort ? state.cutRuns + 1 : 0,
        deferred,
      };
  run.checkpoint = JSON.stringify(next);

  // The position is already set: a finding that cannot be recorded must not lose it.
  try {
    await reportDiscoveryFindings(
      [...unknownPayment, ...waiting],
      notAttempted,
      notHeld,
      run.stoppedShort,
      next,
    );
  } catch (error) {
    run.errors.push(`Refund discovery findings: ${errorMessageOf(error)}`);
  }
  return run;
}

/**
 * Once per run: the refunds the handler deferred, the ones never handed over, the ones no longer
 * retried, and a pass a bound keeps cutting. Every finding is recorded for the console. Sentry
 * hears of a refund no row here explains only with live keys: environments share one Razorpay
 * test account, so with a test key it is another database's. A failing hand-over always reports.
 */
async function reportDiscoveryFindings(
  unknownPayment: string[],
  notAttempted: NotAttempted,
  notHeld: NotHeld[],
  stoppedShort: DiscoveryStoppedShort | null,
  next: DiscoveryState,
): Promise<void> {
  const live = collectionsAreLive();
  if (unknownPayment.length > 0) {
    const message = `Refund discovery: ${unknownPayment.length} gateway refund(s) were deferred by the handler in this run or within the last 6 hours: no payment, top-up or invoice row holds their gateway payment, or the payment row still awaits its capture; nothing was written for them`;
    await reportStandingFinding(
      {
        key: `${REFUND_DISCOVERY_JOB}:discovery-unknown-payment`,
        ids: unknownPayment,
        message,
      },
      live
        ? () =>
            reportSentryMessage(message, {
              subsystem: "payments",
              op: "refund-discovery.unknown-payment",
              level: "warning",
              tags: { provider: "razorpay" },
              extra: { gatewayRefundIds: unknownPayment },
            })
        : undefined,
    );
  }
  const notHandedOver = notAttemptedFinding("Refund", notAttempted);
  if (notHandedOver) {
    await reportStandingFinding({
      key: `${REFUND_DISCOVERY_JOB}:discovery-not-attempted`,
      ...notHandedOver,
    });
  }
  await reportNotHeld(
    "discovery-not-held",
    notHeld.filter((entry) => entry.kind !== "failed"),
    live,
  );
  // Its own key: an id already recorded as merely waiting must not silence its failure.
  await reportNotHeld(
    "discovery-not-held-failed",
    notHeld.filter((entry) => entry.kind === "failed"),
    true,
  );
  if (stoppedShort && next.cutRuns >= CUT_RUNS_BEFORE_FINDING) {
    await reportStandingFinding({
      key: `${REFUND_DISCOVERY_JOB}:discovery-cut`,
      ids: [stoppedShort.bound],
      message: `Refund discovery was cut by its ${stoppedShort.bound} bound on ${next.cutRuns} runs in a row; gateway refunds created after ${new Date((next.window?.to ?? 0) * 1000).toISOString()} are not read until the window ends`,
    });
  }
}

async function reportNotHeld(
  key: string,
  notHeld: NotHeld[],
  toSentry: boolean,
): Promise<void> {
  if (notHeld.length === 0) return;
  const ids = notHeld.map((entry) => entry.id);
  const groups = Object.entries(NOT_HELD_GROUPS)
    .map(([kind, label]) => ({
      label,
      ids: notHeld.filter((entry) => entry.kind === kind).map((e) => e.id),
    }))
    .filter((group) => group.ids.length > 0)
    .map((group) => `${group.label}: ${group.ids.join(", ")}`);
  const message = `Refund discovery: ${notHeld.length} gateway refund(s) are no longer retried and need an operator: one deferred or never handed over leaves 7 days after the gateway created it, one still pending after 30 days, one whose hand-over threw ${MAX_HANDOVER_FAILURES} times or was refused for its currency at once, and one met with no room left to remember it at once. ${groups.join(". ")}. Record each by hand`;
  await reportStandingFinding(
    { key: `${REFUND_DISCOVERY_JOB}:${key}`, ids, message },
    toSentry
      ? () =>
          reportSentryMessage(message, {
            subsystem: "payments",
            op: "refund-discovery.not-held",
            level: "error",
            tags: { provider: "razorpay" },
            extra: { gatewayRefundIds: ids },
            // The message lists ids, so grouping by text would open an issue per set.
            fingerprint: ["refund-discovery", "not-held"],
          })
      : undefined,
  );
}
