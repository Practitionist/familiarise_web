/**
 * Dispute discovery: pages the gateway's dispute list and hands each dispute
 * the database does not hold, holds in another status, or holds decided with
 * no deduction recorded, to the dispute webhook's own handlers. It crosses the
 * vendor boundary: only the gateway knows of a dispute whose webhook never
 * arrived.
 */

import type { DisputeStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import type { ConfigSkip } from "@/lib/cron/config-skip";
import { getRazorpayClient } from "@/lib/payments/core/razorpay";
import { listRazorpayDisputes } from "@/lib/payments/core/razorpay-disputes";
import {
  recordDisputeFee,
  unbookedDisputeFees,
} from "@/lib/payments/dispute-fee";
import {
  isTerminalDisputeChange,
  mapDisputeStatus,
  recordedDeductionPaise,
} from "@/lib/payments/dispute-status";
import { heldReceiptCaptures } from "@/lib/payments/receipt-dispute";
import {
  errorMessageOf,
  reportSentryMessage,
} from "@/lib/observability/report";
import { reportStandingFinding } from "@/lib/observability/standing-finding";
import type { RazorpayListedDispute } from "@/schemas/webhooks/razorpay";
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
const DISPUTE_DISCOVERY_JOB = "reconcile-disputes";

/** The gateway's largest page. */
const PAGE_SIZE = 100;
const MAX_PAGES_PER_RUN = 3;

/**
 * The list takes no time filter and a dispute carries no update time, so the
 * pass walks the whole list: `skip` is where the next run starts, and it
 * returns to 0 at the last page. `cutRuns` counts runs in a row a bound ended.
 * `deferred` are disputes the handler deferred after its gateway read, with
 * when each was last tried, so a walk does not repeat that read every time,
 * and disputes whose hand-over threw, with how often.
 */
const stateSchema = z.object({
  skip: z.number().int().nonnegative(),
  cutRuns: z.number().int().nonnegative(),
  deferred: z
    .array(z.object(rememberedEntryShape))
    .max(MAX_REMEMBERED_DEFERRALS)
    .default([]),
});
type DiscoveryState = z.infer<typeof stateSchema>;

export interface DisputeDiscoveryRun {
  /** Set when the pass did not run. */
  skipped?: ConfigSkip;
  /** Disputes the gateway returned in this run. */
  listed: number;
  /** Disputes with no row before this run that the handlers created. */
  imported: number;
  /** Disputes whose row already holds the listed status. */
  alreadyKnown: number;
  /** Disputes whose row moved to the listed status. */
  updated: number;
  /** Disputes whose row differs from the listing and that the handler left as they were. */
  notAdopted: number;
  /** Disputes under review that the list shows open: never moved back from a list, which may be older than the row. */
  listedBehind: number;
  /** Disputes the handler deferred in this run: no payment row is held for them, it is still PENDING, or a first-seen loss has no booking journal to reverse. */
  unknownPayment: number;
  /** Remembered and passed over with no hand-over: deferred by the handler within the retry time, or met after the run's bound on gateway reads was spent. */
  waiting: number;
  /** Disputes with no payment under their capture id that were not tried because no deferral could be remembered any more. */
  untried: number;
  /** Disputes no longer handed over: the hand-over threw its last allowed time, or threw and could not be remembered. */
  failing: number;
  errors: string[];
  stoppedShort: DiscoveryStoppedShort | null;
  /** The position the next run resumes from; absent when the pass did not run. */
  checkpoint?: string;
}

/** One id per listed dispute, status and phase, so a handler records what it did not adopt once. */
function discoveryEventId(listed: RazorpayListedDispute): string {
  return `dispute-discovery:${listed.id}:${listed.status.toLowerCase()}:${listed.phase ?? "none"}`;
}

/**
 * Hands an unknown dispute to the webhook's create path with its listed status.
 * The handler records it, places its holds and, when it is already decided,
 * settles the verdict, all in one transaction. "not-adopted": a webhook stored
 * the row first, and it does not hold the listed status.
 */
async function importDispute(
  listed: RazorpayListedDispute,
  mapped: DisputeStatus | null,
): Promise<"imported" | "not-adopted" | "unknown-payment"> {
  const { handleDisputeCreated, DeferSignal } =
    await import("@/app/api/webhooks/utils");
  const created = await handleDisputeCreated(
    listed.id,
    listed.payment_id,
    listed.amount,
    listed.currency,
    listed.reason_description || listed.reason_code || "unknown",
    listed.status,
    listed.respond_by ?? null,
    listed.deduct_at_onset === false,
    {
      // The redrive flag keeps an unknown payment to this pass's one report a run.
      isRedrive: true,
      phase: listed.phase ?? null,
      webhookEventId: discoveryEventId(listed),
      amountDeductedPaise: listed.amount_deducted ?? null,
    },
  );
  if (created instanceof DeferSignal) return "unknown-payment";
  if (mapped === null) return "imported";
  const stored = await prisma.dispute.findUnique({
    where: { disputeId: listed.id },
    select: { status: true },
  });
  return stored?.status === mapped ? "imported" : "not-adopted";
}

/** Hands a held dispute's listed status to the webhook's update path; true when the row took it. */
async function updateDispute(
  listed: RazorpayListedDispute,
  stored: DisputeStatus,
  mapped: DisputeStatus | null,
): Promise<boolean> {
  const { handleDisputeUpdated } = await import("@/app/api/webhooks/utils");
  await handleDisputeUpdated(
    listed.id,
    listed.status,
    null,
    listed.respond_by ?? null,
    listed.amount_deducted ?? null,
    listed.phase ?? null,
    discoveryEventId(listed),
    listed.currency,
  );
  if (mapped === null || mapped === stored) return false;
  const after = await prisma.dispute.findUnique({
    where: { disputeId: listed.id },
    select: { status: true },
  });
  return after?.status === mapped;
}

/**
 * The stored status of the page's disputes, the ones holding no recorded
 * deduction, and the listed capture ids a payment row holds: the handler
 * reads the gateway only for the others.
 */
async function readPageRows(page: RazorpayListedDispute[]) {
  const rows = await prisma.dispute.findMany({
    where: { disputeId: { in: page.map((dispute) => dispute.id) } },
    select: { disputeId: true, status: true, deductedAmountPaise: true },
  });
  const stored = new Map(rows.map((row) => [row.disputeId, row.status]));
  const unrecorded = new Set(
    rows
      .filter((row) => row.deductedAmountPaise === null)
      .map((row) => row.disputeId),
  );
  const unseen = page.filter((dispute) => !stored.has(dispute.id));
  const heldCaptures = new Set(
    unseen.length === 0
      ? []
      : (
          await prisma.payment.findMany({
            where: {
              gatewayPaymentId: { in: unseen.map((d) => d.payment_id) },
            },
            select: { gatewayPaymentId: true },
          })
        ).map((row) => row.gatewayPaymentId),
  );
  // An organisation's top-up, its invoice payment and a held capture are read by the capture id too.
  for (const id of await heldReceiptCaptures(unseen.map((d) => d.payment_id))) {
    heldCaptures.add(id);
  }
  return {
    stored,
    unrecorded,
    heldCaptures,
    unbookedFees: await unbookedDisputeFees(page),
  };
}

type RememberedDispute = Omit<DiscoveryState["deferred"][number], "id">;

/** What one run gathers across its pages. */
interface DisputePass {
  run: DisputeDiscoveryRun;
  nowSeconds: number;
  remembered: Map<string, RememberedDispute>;
  unknownPayment: string[];
  waiting: string[];
  notAttempted: NotAttempted;
  failing: { givenUp: string[]; unremembered: string[] };
  gatewayReadDeferrals: { all: number; newcomers: number };
}

/** One listed dispute with what the page's rows say about it. */
interface ListedDispute {
  listed: RazorpayListedDispute;
  /** The stored status; undefined when the dispute has no row. */
  status: DisputeStatus | undefined;
  mapped: DisputeStatus | null;
  /** True when the handler would read the gateway for its payment. */
  needsGatewayRead: boolean;
  /** True when the row holds the listed decided status with no deduction recorded, and the listing carries one to record. */
  fillsDeduction: boolean;
  /** True when the listing carries a fee, or its return, that the books do not hold. */
  bringsFee: boolean;
}

/** True when the dispute needs no hand-over in this run; counts and remembers why. */
function passOverDispute(pass: DisputePass, item: ListedDispute): boolean {
  const { run, remembered } = pass;
  const { listed, status, mapped } = item;
  const prior = remembered.get(listed.id);
  // A deferral ends once the dispute has a row; a thrown hand-over is kept until one succeeds.
  if (status !== undefined && !prior?.failures) {
    remembered.delete(listed.id);
  }
  if (
    status !== undefined &&
    status === mapped &&
    !isTerminalDisputeChange(status, mapped, listed.phase)
  ) {
    run.alreadyKnown++;
    if (!item.fillsDeduction && !item.bringsFee) {
      remembered.delete(listed.id);
      return true;
    }
    // Handed over below: the handler's replay path fills the missing figure or books the fee and changes nothing else.
  }
  // A re-open is adopted from its webhook or the poll of stored disputes, which reads that dispute fresh.
  if (status === "UNDER_REVIEW" && mapped === "NEEDS_RESPONSE") {
    remembered.delete(listed.id);
    run.listedBehind++;
    return true;
  }
  if (givenUp(prior)) {
    pass.failing.givenUp.push(listed.id);
    return true;
  }
  if (!item.needsGatewayRead) return false;
  const turn = gatewayReadTurn(
    remembered,
    listed.id,
    { triedAt: pass.nowSeconds - DEFERRED_RETRY_SECONDS, untried: true },
    pass.nowSeconds,
    pass.gatewayReadDeferrals,
  );
  if (turn === "try") return false;
  if (turn === "wait") pass.waiting.push(listed.id);
  else if (turn === "untried") pass.notAttempted.untried.push(listed.id);
  else if (turn === "later") pass.notAttempted.overRunBound.push(listed.id);
  else pass.notAttempted.outranked.push(listed.id);
  return true;
}

/** Hands one dispute to the webhook's handlers and counts the outcome; a throw is remembered, never rethrown. */
async function handOverDispute(
  pass: DisputePass,
  item: ListedDispute,
): Promise<void> {
  const { run, remembered, nowSeconds } = pass;
  const { listed, status, mapped } = item;
  try {
    if (status !== undefined) {
      const moved = await updateDispute(listed, status, mapped);
      if (moved) run.updated++;
      else if (!item.fillsDeduction && !item.bringsFee) run.notAdopted++;
    } else {
      const imported = await importDispute(listed, mapped);
      if (imported === "imported") run.imported++;
      else if (imported === "not-adopted") run.notAdopted++;
      else {
        pass.unknownPayment.push(listed.id);
        if (item.needsGatewayRead) {
          pass.gatewayReadDeferrals.all++;
          // A newcomer tried while the memory is full is not kept; it is tried again when next met.
          if (
            remembered.has(listed.id) ||
            remembered.size < MAX_REMEMBERED_DEFERRALS
          ) {
            remembered.set(listed.id, { triedAt: nowSeconds });
          } else pass.gatewayReadDeferrals.newcomers++;
        }
        return;
      }
    }
    if (item.bringsFee) await recordDisputeFee(listed.id, listed.fee);
    remembered.delete(listed.id);
  } catch (error) {
    run.errors.push(`Dispute ${listed.id}: ${errorMessageOf(error)}`);
    const kept = rememberFailure(
      remembered,
      listed.id,
      { triedAt: nowSeconds },
      nowSeconds,
      error,
    );
    if (kept === "given-up") pass.failing.givenUp.push(listed.id);
    else if (kept === "no-room") pass.failing.unremembered.push(listed.id);
  }
}

/**
 * One listed page: "handled" when every dispute on it was handed over or
 * passed over, "cut" when the run's deadline stopped it first, "unread" when
 * its rows could not be read (the error is in the run's result).
 */
async function handleDisputePage(
  pass: DisputePass,
  page: RazorpayListedDispute[],
  outOfTime: () => boolean,
): Promise<"handled" | "cut" | "unread"> {
  let rows: Awaited<ReturnType<typeof readPageRows>>;
  try {
    rows = await readPageRows(page);
  } catch (error) {
    pass.run.errors.push(`Dispute lookup: ${errorMessageOf(error)}`);
    return "unread";
  }
  const { stored, unrecorded, heldCaptures, unbookedFees } = rows;
  for (const listed of page) {
    const status = stored.get(listed.id);
    const mapped = mapDisputeStatus(listed.status);
    const item: ListedDispute = {
      listed,
      status,
      mapped,
      needsGatewayRead:
        status === undefined && !heldCaptures.has(listed.payment_id),
      fillsDeduction:
        mapped !== null &&
        status === mapped &&
        unrecorded.has(listed.id) &&
        recordedDeductionPaise(
          mapped,
          listed.amount,
          listed.amount_deducted ?? null,
        ) !== null,
      bringsFee: unbookedFees.has(listed.id),
    };
    if (passOverDispute(pass, item)) continue;
    if (outOfTime()) return "cut";
    await handOverDispute(pass, item);
  }
  return "handled";
}

/**
 * One bounded pass. The position moves past a page when every dispute on it
 * was handed over or passed over as remembered; a hand-over that throws is
 * remembered and tried again when the walk next meets it, a few times. Only a
 * deadline cut or a failed read keeps the page.
 */
export async function discoverGatewayDisputes(
  outOfTime: () => boolean,
  now: Date = new Date(),
): Promise<DisputeDiscoveryRun> {
  const run: DisputeDiscoveryRun = {
    listed: 0,
    imported: 0,
    alreadyKnown: 0,
    updated: 0,
    notAdopted: 0,
    listedBehind: 0,
    unknownPayment: 0,
    waiting: 0,
    untried: 0,
    failing: 0,
    errors: [],
    stoppedShort: null,
  };
  if (!getRazorpayClient()) {
    return {
      ...run,
      skipped: "RAZORPAY_KEY_ID or RAZORPAY_SECRET not configured",
    };
  }

  const state: DiscoveryState = (await readDiscoveryState(
    DISPUTE_DISCOVERY_JOB,
    stateSchema,
  )) ?? { skip: 0, cutRuns: 0, deferred: [] };

  const nowSeconds = Math.floor(now.getTime() / 1000);
  const pass: DisputePass = {
    run,
    nowSeconds,
    // An entry last tried this long ago is forgotten before any work is chosen, so its dispute starts afresh in this run.
    remembered: new Map(
      state.deferred
        .filter((entry) => entry.triedAt > nowSeconds - DEFERRED_KEEP_SECONDS)
        .map(({ id, ...entry }) => [id, entry]),
    ),
    unknownPayment: [],
    waiting: [],
    notAttempted: { overRunBound: [], outranked: [], untried: [] },
    failing: { givenUp: [], unremembered: [] },
    gatewayReadDeferrals: { all: 0, newcomers: 0 },
  };
  let skip = state.skip;
  let pagesHandled = 0;
  let listDone = false;

  while (!listDone) {
    if (outOfTime()) {
      run.stoppedShort = { bound: "deadline", pagesHandled };
      break;
    }
    if (pagesHandled >= MAX_PAGES_PER_RUN) {
      run.stoppedShort = { bound: "pages", pagesHandled };
      break;
    }
    let page: RazorpayListedDispute[];
    try {
      page = await listRazorpayDisputes(PAGE_SIZE, skip);
    } catch (error) {
      run.errors.push(`Dispute list: ${errorMessageOf(error)}`);
      break;
    }
    run.listed += page.length;

    const outcome = await handleDisputePage(pass, page, outOfTime);
    if (outcome === "unread") break;
    if (outcome === "cut") {
      run.stoppedShort = { bound: "deadline", pagesHandled };
      break;
    }
    pagesHandled++;
    skip += page.length;
    listDone = page.length < PAGE_SIZE;
  }

  const { unknownPayment, waiting, notAttempted, failing } = pass;
  run.unknownPayment = unknownPayment.length;
  run.waiting =
    waiting.length +
    notAttempted.overRunBound.length +
    notAttempted.outranked.length;
  run.untried = notAttempted.untried.length;
  run.failing = failing.givenUp.length + failing.unremembered.length;
  const deferred = [...pass.remembered].map(([id, entry]) => ({
    id,
    ...entry,
  }));
  const next: DiscoveryState = listDone
    ? { skip: 0, cutRuns: 0, deferred }
    : {
        skip,
        cutRuns: run.stoppedShort ? state.cutRuns + 1 : 0,
        deferred,
      };
  run.checkpoint = JSON.stringify(next);

  // The position is already set: a finding that cannot be recorded must not lose it.
  try {
    await reportDiscoveryFindings(
      [...unknownPayment, ...waiting],
      notAttempted,
      failing,
      run.stoppedShort,
      next,
    );
  } catch (error) {
    run.errors.push(`Dispute discovery findings: ${errorMessageOf(error)}`);
  }
  return run;
}

/** Once per run: the disputes the handler deferred, the ones never handed over, the ones whose hand-over keeps throwing, and a pass a bound keeps cutting. */
async function reportDiscoveryFindings(
  unknownPayment: string[],
  notAttempted: NotAttempted,
  failing: { givenUp: string[]; unremembered: string[] },
  stoppedShort: DiscoveryStoppedShort | null,
  next: DiscoveryState,
): Promise<void> {
  if (unknownPayment.length > 0) {
    const message = `Dispute discovery: ${unknownPayment.length} gateway dispute(s) were deferred by the handler in this run or within the last 6 hours: no payment row is held for them, or it is still PENDING, or the dispute is already lost and its payment has no booking journal to reverse; nothing was written for them`;
    await reportStandingFinding(
      {
        key: `${DISPUTE_DISCOVERY_JOB}:discovery-unknown-payment`,
        ids: unknownPayment,
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: "dispute-discovery.unknown-payment",
          level: "error",
          tags: { provider: "razorpay" },
          extra: { gatewayDisputeIds: unknownPayment },
        }),
    );
  }
  const notHandedOver = notAttemptedFinding("Dispute", notAttempted);
  if (notHandedOver) {
    await reportStandingFinding({
      key: `${DISPUTE_DISCOVERY_JOB}:discovery-not-attempted`,
      ...notHandedOver,
    });
  }
  // Two keys: a standing finding is told apart by its ids alone, so one report must not stand in for the other.
  const rowsAsLeft = `(each error is in its run's result); their rows are as the last successful write left them`;
  if (failing.givenUp.length > 0) {
    // A throw is stored as tried one retry time earlier, so its entry outlives the throw by the keep time less the retry time.
    const retriedAfterHours =
      (DEFERRED_KEEP_SECONDS - DEFERRED_RETRY_SECONDS) / 3600;
    await reportFailingHandOvers(
      "failing",
      failing.givenUp,
      `Dispute discovery: the hand-over of ${failing.givenUp.length} gateway dispute(s) was refused for its currency or threw ${MAX_HANDOVER_FAILURES} times, and each is handed over again only by the first walk that reaches it ${retriedAfterHours} hours or more after its last throw ${rowsAsLeft}: ${failing.givenUp.join(", ")}`,
    );
  }
  if (failing.unremembered.length > 0) {
    await reportFailingHandOvers(
      "failing-unremembered",
      failing.unremembered,
      `Dispute discovery: the hand-over of ${failing.unremembered.length} gateway dispute(s) threw while ${MAX_REMEMBERED_DEFERRALS} ids were already remembered, so the failures are not counted and each is handed over again whenever the walk next reaches it ${rowsAsLeft}: ${failing.unremembered.join(", ")}`,
    );
  }
  if (stoppedShort && next.cutRuns >= CUT_RUNS_BEFORE_FINDING) {
    await reportStandingFinding({
      key: `${DISPUTE_DISCOVERY_JOB}:discovery-cut`,
      ids: [stoppedShort.bound],
      message: `Dispute discovery was cut by its ${stoppedShort.bound} bound on ${next.cutRuns} runs in a row; the dispute list is read ${MAX_PAGES_PER_RUN * PAGE_SIZE} at a time and the next run resumes at ${next.skip}`,
    });
  }
}

/** One standing finding, with its Sentry error, for hand-overs that keep throwing. */
async function reportFailingHandOvers(
  kind: "failing" | "failing-unremembered",
  ids: string[],
  message: string,
): Promise<void> {
  await reportStandingFinding(
    { key: `${DISPUTE_DISCOVERY_JOB}:discovery-${kind}`, ids, message },
    () =>
      reportSentryMessage(message, {
        subsystem: "payments",
        op: `dispute-discovery.${kind}`,
        level: "error",
        tags: { provider: "razorpay" },
        extra: { gatewayDisputeIds: ids },
      }),
  );
}
