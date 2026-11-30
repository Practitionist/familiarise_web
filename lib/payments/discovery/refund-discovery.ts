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
  getRazorpayClient,
  listRazorpayRefundsCreatedBetween,
  withRazorpaySdkTimeout,
} from "@/lib/payments/core/razorpay";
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
 * `since` is the end of the last window read to its last page. `window` is one
 * still being paged: its bounds stay fixed so `skip` keeps its meaning across
 * runs. `cutRuns` counts runs in a row that a bound ended. `deferred` are
 * refunds the handler deferred, whose hand-over threw, or that are `pending`
 * at the gateway with no Refund row, with when the gateway created each and
 * when it was last tried: the next window opens no later than the oldest of
 * them still being tried.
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
    .max(MAX_REMEMBERED_DEFERRALS)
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
  /** Refunds no longer retried: created over 7 days ago, a hand-over that threw its last allowed time, or met when no more could be remembered. */
  notHeld: number;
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
} as const;
type NotHeld = { id: string; kind: keyof typeof NOT_HELD_GROUPS };

/** The heading an expired remembered refund is reported under. */
function expiredKind(entry: {
  failures?: number;
  untried?: boolean;
  pending?: boolean;
}): NotHeld["kind"] {
  if (entry.failures) return "failed";
  if (entry.untried) return "untried";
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
    listed.currency || "INR",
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

/** The page's refunds that already have a row, and the order of each payment row that holds a listed capture id. */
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
  return { known, localOrders };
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
  gatewayReadDeferrals: number;
  pendingWaits: number;
}

/** Remembers `entry` when the id is already remembered or room is left; false otherwise. */
function rememberRefund(
  pass: RefundPass,
  id: string,
  entry: RememberedRefund,
): boolean {
  const { remembered } = pass;
  if (!remembered.has(id) && remembered.size >= MAX_REMEMBERED_DEFERRALS) {
    return false;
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
  // A remembered pending refund the list now shows settled is due at once: its booking does not
  // wait out the retry time, and the mark is kept until the handler has taken it.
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
            triedAt: Math.min(
              prior.triedAt,
              nowSeconds - DEFERRED_RETRY_SECONDS,
            ),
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
): boolean {
  const { run, remembered } = pass;
  if (known) {
    run.alreadyKnown++;
    remembered.delete(listed.id);
    return true;
  }
  if (mapGatewayRefundStatus(listed.status) === RefundStatus.FAILED) {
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
      if (localOrderId === undefined) pass.gatewayReadDeferrals++;
      if (!rememberRefund(pass, listed.id, tried)) {
        pass.notHeld.push({ id: listed.id, kind: "deferred" });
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
      pass.notHeld.push({ id: listed.id, kind: "pending" });
    }
  } catch (error) {
    run.errors.push(`Refund ${listed.id}: ${errorMessageOf(error)}`);
    const kept = rememberFailure(remembered, listed.id, tried, nowSeconds);
    if (kept !== "retry") pass.notHeld.push({ id: listed.id, kind: "failed" });
  }
}

/**
 * One listed page: "handled" when every refund on it was handed over or passed
 * over, "cut" when the run's deadline stopped it first, "unread" when its rows
 * could not be read (the error is in the run's result).
 */
async function handleRefundPage(
  pass: RefundPass,
  page: RazorpayListedRefund[],
  outOfTime: () => boolean,
): Promise<"handled" | "cut" | "unread"> {
  let rows: Awaited<ReturnType<typeof readPageRows>>;
  try {
    rows = await readPageRows(page);
  } catch (error) {
    pass.run.errors.push(`Refund lookup: ${errorMessageOf(error)}`);
    return "unread";
  }
  const { known, localOrders } = rows;
  for (const listed of page) {
    const localOrderId = localOrders.get(listed.payment_id);
    if (passOverRefund(pass, listed, known.has(listed.id), localOrderId)) {
      continue;
    }
    if (outOfTime()) return "cut";
    await handOverRefund(pass, listed, localOrderId);
  }
  return "handled";
}

/** At a window's end: forgets the remembered refunds 7 days past their creation and names the ones to report. */
function expireRemembered(pass: RefundPass, windowTo: number): void {
  // The webhook sweep gives up at the same age. One given up on was reported then.
  for (const [id, entry] of pass.remembered) {
    if (entry.createdAt > windowTo - DEFERRED_KEEP_SECONDS) continue;
    if (entry.settled) continue;
    pass.remembered.delete(id);
    if (givenUp(entry)) continue;
    pass.notHeld.push({ id, kind: expiredKind(entry) });
  }
}

/**
 * One bounded pass. The position moves past a page when every refund on it was
 * handed over or passed over as remembered, and past a window only at its last
 * page. A refund the handler defers, or whose hand-over throws, is remembered
 * and holds the next window open back to its creation until it is imported, 7
 * days old, or has thrown as often as it is tried.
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
  // One second earlier, whether or not the gateway's `from` is inclusive.
  const oldestDeferred = Math.min(
    ...state.deferred
      .filter((entry) => !givenUp(entry))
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

  const pass: RefundPass = {
    run,
    nowSeconds,
    remembered: new Map(state.deferred.map(({ id, ...entry }) => [id, entry])),
    unknownPayment: [],
    waiting: [],
    notAttempted: { overRunBound: [], outranked: [], untried: [] },
    notHeld: [],
    gatewayReadDeferrals: 0,
    pendingWaits: 0,
  };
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
    if (outcome === "cut") {
      run.stoppedShort = { bound: "deadline", pagesHandled };
      break;
    }
    pagesHandled++;
    skip += page.length;
    windowDone = page.length < PAGE_SIZE;
  }

  if (windowDone) expireRemembered(pass, window.to);
  const { unknownPayment, waiting, notAttempted, notHeld } = pass;
  run.unknownPayment = unknownPayment.length;
  run.waiting =
    waiting.length +
    notAttempted.overRunBound.length +
    notAttempted.outranked.length +
    pass.pendingWaits;
  run.notHeld = notHeld.length + notAttempted.untried.length;
  const deferred = [...pass.remembered].map(([id, entry]) => ({
    id,
    ...entry,
  }));
  const next: DiscoveryState = windowDone
    ? { since: window.to, window: null, cutRuns: 0, deferred }
    : {
        since: state.since,
        window: { ...window, skip },
        cutRuns: run.stoppedShort ? state.cutRuns + 1 : state.cutRuns,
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

/** Once per run: the refunds the handler deferred, the ones never handed over, the ones no longer retried, and a pass a bound keeps cutting. */
async function reportDiscoveryFindings(
  unknownPayment: string[],
  notAttempted: NotAttempted,
  notHeld: NotHeld[],
  stoppedShort: DiscoveryStoppedShort | null,
  next: DiscoveryState,
): Promise<void> {
  if (unknownPayment.length > 0) {
    const message = `Refund discovery: ${unknownPayment.length} gateway refund(s) were deferred by the handler in this run or within the last 6 hours: no payment, top-up or invoice row holds their gateway payment, or the payment row still awaits its capture; nothing was written for them`;
    await reportStandingFinding(
      {
        key: `${REFUND_DISCOVERY_JOB}:discovery-unknown-payment`,
        ids: unknownPayment,
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: "refund-discovery.unknown-payment",
          level: "warning",
          tags: { provider: "razorpay" },
          extra: { gatewayRefundIds: unknownPayment },
        }),
    );
  }
  const notHandedOver = notAttemptedFinding("Refund", notAttempted);
  if (notHandedOver) {
    await reportStandingFinding({
      key: `${REFUND_DISCOVERY_JOB}:discovery-not-attempted`,
      ...notHandedOver,
    });
  }
  if (notHeld.length > 0) {
    const ids = notHeld.map((entry) => entry.id);
    const groups = Object.entries(NOT_HELD_GROUPS)
      .map(([kind, label]) => ({
        label,
        ids: notHeld.filter((entry) => entry.kind === kind).map((e) => e.id),
      }))
      .filter((group) => group.ids.length > 0)
      .map((group) => `${group.label}: ${group.ids.join(", ")}`);
    const message = `Refund discovery: ${notHeld.length} gateway refund(s) are no longer retried: 7 days have passed since the gateway created them, their hand-over threw ${MAX_HANDOVER_FAILURES} times, or ${MAX_REMEMBERED_DEFERRALS} refunds were already remembered. ${groups.join(". ")}. Record each by hand`;
    await reportStandingFinding(
      {
        key: `${REFUND_DISCOVERY_JOB}:discovery-not-held`,
        ids,
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: "refund-discovery.not-held",
          level: "error",
          tags: { provider: "razorpay" },
          extra: { gatewayRefundIds: ids },
        }),
    );
  }
  if (stoppedShort && next.cutRuns >= CUT_RUNS_BEFORE_FINDING) {
    await reportStandingFinding({
      key: `${REFUND_DISCOVERY_JOB}:discovery-cut`,
      ids: [stoppedShort.bound],
      message: `Refund discovery was cut by its ${stoppedShort.bound} bound on ${next.cutRuns} runs in a row; gateway refunds created after ${new Date((next.window?.to ?? 0) * 1000).toISOString()} are not read until the window ends`,
    });
  }
}
