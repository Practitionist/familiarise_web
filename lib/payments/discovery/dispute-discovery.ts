/**
 * Dispute discovery: pages the gateway's dispute list and hands each dispute
 * the database does not hold, or holds in another status, to the dispute
 * webhook's own handlers. It crosses the vendor boundary: only the gateway
 * knows of a dispute whose webhook never arrived.
 */

import type { DisputeStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import type { ConfigSkip } from "@/lib/cron/config-skip";
import { getRazorpayClient } from "@/lib/payments/core/razorpay";
import { listRazorpayDisputes } from "@/lib/payments/core/razorpay-disputes";
import {
  isTerminalDisputeChange,
  mapDisputeStatus,
} from "@/lib/payments/dispute-status";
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
  /** Disputes the handler deferred in this run: no payment row is held for them, or it is still PENDING. */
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
 * Replays the two webhooks in order: the dispute is created open, which places
 * its holds, and then moved to the listed status, which settles a verdict. A
 * row a webhook wrote meanwhile is not judged by the replayed opening.
 */
async function importDispute(
  listed: RazorpayListedDispute,
): Promise<"imported" | "unknown-payment"> {
  const { handleDisputeCreated, handleDisputeUpdated, DeferSignal } =
    await import("@/app/api/webhooks/utils");
  const eventId = discoveryEventId(listed);
  const created = await handleDisputeCreated(
    listed.id,
    listed.payment_id,
    listed.amount,
    listed.currency || "INR",
    listed.reason_description || listed.reason_code || "unknown",
    "open",
    listed.respond_by ?? null,
    listed.deduct_at_onset === false,
    // The redrive flag keeps an unknown payment to this pass's one report a run.
    {
      isRedrive: true,
      phase: listed.phase ?? null,
      webhookEventId: eventId,
      replayedOpen: true,
    },
  );
  if (created instanceof DeferSignal) return "unknown-payment";
  if (mapDisputeStatus(listed.status) !== "NEEDS_RESPONSE") {
    await handleDisputeUpdated(
      listed.id,
      listed.status,
      null,
      listed.respond_by ?? null,
      listed.amount_deducted ?? null,
      listed.phase ?? null,
      eventId,
    );
  }
  return "imported";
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
  );
  if (mapped === null || mapped === stored) return false;
  const after = await prisma.dispute.findUnique({
    where: { disputeId: listed.id },
    select: { status: true },
  });
  return after?.status === mapped;
}

/**
 * The stored status of the page's disputes, and the listed capture ids a
 * payment row holds: the handler reads the gateway only for the others.
 */
async function readPageRows(page: RazorpayListedDispute[]) {
  const stored = new Map(
    (
      await prisma.dispute.findMany({
        where: { disputeId: { in: page.map((dispute) => dispute.id) } },
        select: { disputeId: true, status: true },
      })
    ).map((row) => [row.disputeId, row.status]),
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
  return { stored, heldCaptures };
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
  const remembered = new Map(
    state.deferred.map(({ id, ...entry }) => [id, entry]),
  );
  const failing: string[] = [];
  const unremembered: string[] = [];
  const unknownPayment: string[] = [];
  const waiting: string[] = [];
  const overRunBound: string[] = [];
  const outranked: string[] = [];
  const untried: string[] = [];
  let gatewayReadDeferrals = 0;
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

    let rows: Awaited<ReturnType<typeof readPageRows>>;
    try {
      rows = await readPageRows(page);
    } catch (error) {
      run.errors.push(`Dispute lookup: ${errorMessageOf(error)}`);
      break;
    }
    const { stored, heldCaptures } = rows;
    let cutInPage = false;
    for (const listed of page) {
      const status = stored.get(listed.id);
      const mapped = mapDisputeStatus(listed.status);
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
        remembered.delete(listed.id);
        run.alreadyKnown++;
        continue;
      }
      // A re-open is adopted from its webhook or the poll of stored disputes, which reads that dispute fresh.
      if (status === "UNDER_REVIEW" && mapped === "NEEDS_RESPONSE") {
        remembered.delete(listed.id);
        run.listedBehind++;
        continue;
      }
      if (givenUp(prior)) {
        failing.push(listed.id);
        continue;
      }
      const needsGatewayRead =
        status === undefined && !heldCaptures.has(listed.payment_id);
      if (needsGatewayRead) {
        const turn = gatewayReadTurn(
          remembered,
          listed.id,
          { triedAt: nowSeconds - DEFERRED_RETRY_SECONDS, untried: true },
          nowSeconds,
          gatewayReadDeferrals,
        );
        if (turn !== "try") {
          if (turn === "wait") waiting.push(listed.id);
          else if (turn === "untried") untried.push(listed.id);
          else (turn === "later" ? overRunBound : outranked).push(listed.id);
          continue;
        }
      }
      if (outOfTime()) {
        cutInPage = true;
        break;
      }
      try {
        if (status !== undefined) {
          if (await updateDispute(listed, status, mapped)) run.updated++;
          else run.notAdopted++;
        } else if ((await importDispute(listed)) === "imported") {
          run.imported++;
        } else {
          unknownPayment.push(listed.id);
          if (needsGatewayRead) {
            gatewayReadDeferrals++;
            remembered.set(listed.id, { triedAt: nowSeconds });
          }
          continue;
        }
        remembered.delete(listed.id);
      } catch (error) {
        run.errors.push(`Dispute ${listed.id}: ${errorMessageOf(error)}`);
        const kept = rememberFailure(
          remembered,
          listed.id,
          { triedAt: nowSeconds },
          nowSeconds,
        );
        if (kept === "given-up") failing.push(listed.id);
        else if (kept === "no-room") unremembered.push(listed.id);
      }
    }
    if (cutInPage) {
      run.stoppedShort = { bound: "deadline", pagesHandled };
      break;
    }
    pagesHandled++;
    skip += page.length;
    listDone = page.length < PAGE_SIZE;
  }

  run.unknownPayment = unknownPayment.length;
  run.waiting = waiting.length + overRunBound.length + outranked.length;
  run.untried = untried.length;
  run.failing = failing.length + unremembered.length;
  // An entry not tried again for this long is forgotten, and its dispute starts afresh.
  const deferred = [...remembered]
    .filter(([, entry]) => entry.triedAt >= nowSeconds - DEFERRED_KEEP_SECONDS)
    .map(([id, entry]) => ({ id, ...entry }));
  const next: DiscoveryState = listDone
    ? { skip: 0, cutRuns: 0, deferred }
    : {
        skip,
        cutRuns: run.stoppedShort ? state.cutRuns + 1 : state.cutRuns,
        deferred,
      };
  run.checkpoint = JSON.stringify(next);

  // The position is already set: a finding that cannot be recorded must not lose it.
  try {
    await reportDiscoveryFindings(
      [...unknownPayment, ...waiting],
      { overRunBound, outranked, untried },
      { givenUp: failing, unremembered },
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
    const message = `Dispute discovery: ${unknownPayment.length} gateway dispute(s) were deferred by the handler in this run or within the last 6 hours: no payment row is held for them, or it is still PENDING; nothing was written for them`;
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
  const failingIds = [...failing.givenUp, ...failing.unremembered];
  if (failingIds.length > 0) {
    const forgottenAfterHours =
      (DEFERRED_KEEP_SECONDS - DEFERRED_RETRY_SECONDS) / 3600;
    const groups = [
      failing.givenUp.length > 0 &&
        `Hand-over threw ${MAX_HANDOVER_FAILURES} times: ${failing.givenUp.join(", ")}; each is tried again once its entry is forgotten, ${forgottenAfterHours} hours after its last try, when the walk next reaches it`,
      failing.unremembered.length > 0 &&
        `Threw while ${MAX_REMEMBERED_DEFERRALS} ids were already remembered: ${failing.unremembered.join(", ")}; each is tried whenever the walk next reaches it`,
    ].filter(Boolean);
    const message = `Dispute discovery: the hand-over of ${failingIds.length} gateway dispute(s) keeps throwing (each error is in its run's result); their rows are as the last successful write left them. ${groups.join(". ")}`;
    await reportStandingFinding(
      {
        key: `${DISPUTE_DISCOVERY_JOB}:discovery-failing`,
        ids: failingIds,
        message,
      },
      () =>
        reportSentryMessage(message, {
          subsystem: "payments",
          op: "dispute-discovery.failing",
          level: "error",
          tags: { provider: "razorpay" },
          extra: { gatewayDisputeIds: failingIds },
        }),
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
