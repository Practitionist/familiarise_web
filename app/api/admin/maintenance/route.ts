import {
  drainActiveSessions,
  unfreezeChannelsAfterMaintenance,
} from "@/actions/maintenance/drain-sessions";
import { pauseDiscountCodes } from "@/actions/maintenance/pause-discount-codes";
import { runPostRecovery } from "@/actions/maintenance/post-recovery";
import { MaintenancePhase, Prisma } from "@prisma/client";
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";

import { createIncident, resolveIncident } from "@/lib/betterstack";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readJsonBody } from "@/lib/api/parse";
import {
  opsActorOf,
  recordOpsAction,
  type OpsActor,
} from "@/lib/backoffice/ops-action-log";
import {
  getMaintenanceState,
  MaintenancePublishError,
  setMaintenanceState,
  type MaintenanceState,
} from "@/lib/maintenance";
import { signMaintenanceBypassCookie } from "@/lib/maintenance-edge";
import { REDIS_KEYS } from "@/lib/maintenance-keys";
import { mayWriteProductionState } from "@/lib/production-state";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import prisma from "@/lib/prisma";
import {
  withCronLock,
  CronLockHeldError,
  CronLockUnavailableError,
} from "@/lib/cron/with-cron-lock";
import { captureThrottled } from "@/lib/observability/throttled-capture";

async function requireOperator() {
  const result = await requireBackofficeSurface("maintenance.manage");
  if (result.error) return { error: result.error };
  return { actor: opsActorOf(result.session) };
}

// Ended windows are history: their bypass secrets and incident ids stay server-side.
const historySelect = {
  id: true,
  phase: true,
  reason: true,
  scheduledAt: true,
  startedAt: true,
  endedAt: true,
  estimatedEnd: true,
  startedBy: true,
  endedBy: true,
  offlineActivatedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.MaintenanceWindowSelect;

/** The window (null for none) and phase the operator decided on; without it the change acts on whatever is current. */
const expectedField = {
  expected: z
    .object({
      windowId: z.string().max(200).nullable(),
      phase: z.nativeEnum(MaintenancePhase),
    })
    .optional(),
};

const postSchema = z.object({
  ...expectedField,
  phase: z.enum(["DEGRADED", "OFFLINE"]),
  reason: z.string().trim().min(5).max(1000),
  estimatedEnd: z.string().datetime({ offset: true }).optional(),
  bypassDisputeCheck: z.boolean().optional(),
  confirm: z.string().max(40).optional(),
});

const patchSchema = z.object({
  ...expectedField,
  phase: z.enum(["DEGRADED", "OFFLINE"]).optional(),
  reason: z.string().trim().min(5).max(1000),
  estimatedEnd: z.string().datetime({ offset: true }).optional(),
  bypassDisputeCheck: z.boolean().optional(),
  confirm: z.string().max(40).optional(),
});
const endSchema = z.object({
  ...expectedField,
  reason: z.string().trim().min(5).max(1000),
});

/** Refuses a change decided on another window, or on another phase of this one. Run under the control lock. */
async function siteChanged(
  currentPhase: MaintenancePhase,
  expected: z.infer<typeof endSchema>["expected"],
): Promise<NextResponse | null> {
  if (!expected) return null;
  const active = await prisma.maintenanceWindow.findFirst({
    where: { organizationId: null, phase: { not: MaintenancePhase.OFF } },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (
    expected.phase === currentPhase &&
    expected.windowId === (active?.id ?? null)
  )
    return null;
  return NextResponse.json(
    {
      error:
        "The site changed while you had this open, so nothing was done. Look at what it says now and start again.",
      code: "MAINTENANCE_CHANGED",
    },
    { status: 409 },
  );
}

/** Refuses while an open dispute must be answered before the site is back, or within 48 hours of it. No end time, nothing to compare. */
async function urgentDisputesRefusal(
  estimatedEnd: Date | null,
): Promise<NextResponse | null> {
  if (!estimatedEnd) return null;
  const bufferEnd = new Date(estimatedEnd.getTime() + 48 * 60 * 60 * 1000);
  const disputes = await prisma.dispute.findMany({
    where: {
      status: { in: ["NEEDS_RESPONSE", "WARNING_NEEDS_RESPONSE"] },
      dueAt: { gte: new Date(), lte: bufferEnd },
    },
    select: { id: true, dueAt: true, amountPaise: true },
    orderBy: { dueAt: "asc" },
  });
  if (disputes.length === 0) return null;
  return NextResponse.json(
    {
      error: `${disputes.length} ${disputes.length === 1 ? "dispute needs" : "disputes need"} an answer before the site is back, or within two days of it. Answer ${disputes.length === 1 ? "it" : "them"} first.`,
      disputes: disputes.map(withSettlementCurrency),
    },
    { status: 409 },
  );
}

/** Taking the site offline from another phase carries the typed OFFLINE; a retry while offline does not. */
function offlineUnconfirmed(
  currentPhase: MaintenancePhase,
  targetPhase: MaintenancePhase,
  confirm: string | undefined,
): NextResponse | null {
  if (targetPhase !== "OFFLINE" || currentPhase === "OFFLINE") return null;
  if (confirm === TYPED_CONFIRM_WORDS.offline) return null;
  return NextResponse.json(
    {
      error: `Type ${TYPED_CONFIRM_WORDS.offline} to confirm.`,
      code: "CONFIRM_WORD_REQUIRED",
    },
    { status: 400 },
  );
}

/**
 * Run the transition, then `afterCommit` once it committed, including when only its mirror
 * publish failed; a rollback skips it, so vendor state follows only a committed window.
 */
async function commitTransition<T>(
  phase: MaintenancePhase,
  config: Parameters<typeof setMaintenanceState>[1],
  afterCommit: () => Promise<T>,
): Promise<T> {
  try {
    await setMaintenanceState(phase, config);
  } catch (error) {
    if (error instanceof MaintenancePublishError) await afterCommit();
    throw error;
  }
  return afterCommit();
}

/** Open the OFFLINE incident and record it on the committed window that has none yet. */
async function openOfflineIncident(reason: string): Promise<string | null> {
  const incidentId = await createIncident("Platform Maintenance", reason);
  if (incidentId)
    await prisma.maintenanceWindow.updateMany({
      where: {
        organizationId: null,
        phase: "OFFLINE",
        betterstackIncidentId: null,
      },
      data: { betterstackIncidentId: incidentId },
    });
  return incidentId;
}

async function activateOffline(actor: OpsActor, reason: string) {
  const window = await prisma.maintenanceWindow.findFirstOrThrow({
    where: { organizationId: null, phase: "OFFLINE" },
    orderBy: { createdAt: "desc" },
  });
  if (window.offlineActivatedAt) return null;
  const discounts = await pauseDiscountCodes();
  const drain = await drainActiveSessions();
  if (
    drain.errors.length ||
    drain.remainingSessions ||
    drain.remainingChannelFreezes
  )
    return NextResponse.json(
      {
        error:
          "OFFLINE setup is incomplete. Retry activation before starting schema work.",
        phase: "OFFLINE",
        setup: drain,
      },
      { status: 503 },
    );
  const activatedAt = new Date();
  // One audit row per activation: only the request whose CAS stamps the window writes it.
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.maintenanceWindow.updateMany({
      where: { id: window.id, phase: "OFFLINE", offlineActivatedAt: null },
      data: { offlineActivatedAt: activatedAt },
    });
    if (count === 0) return;
    await recordOpsAction(tx, {
      actorUserId: actor.userId,
      actorRole: actor.role,
      surface: "maintenance.manage",
      action: "maintenance.offline-activated",
      targetKind: "MaintenanceWindow",
      targetId: window.id,
      reason,
      before: { offlineActivatedAt: null },
      after: {
        offlineActivatedAt: activatedAt.toISOString(),
        discountCodesPaused: discounts.paused,
        sessionsDrained: drain.drained,
        recordingsStopped: drain.recordingsStopped,
      },
    });
  });
  return null;
}

/**
 * GET /api/admin/maintenance
 * Returns current maintenance state + recent maintenance windows.
 */
export async function GET() {
  const auth = await requireOperator();
  if (auth.error) return auth.error;

  const [state, recentWindows] = await Promise.all([
    getMaintenanceState(),
    prisma.maintenanceWindow.findMany({
      where: { organizationId: null },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: historySelect,
    }),
  ]);

  const bypassCookieToken = state.bypassSecret
    ? await signMaintenanceBypassCookie(state.bypassSecret)
    : null;

  // The body carries the bypass secret: no cache, shared or private, may keep it.
  return NextResponse.json(
    {
      state: { ...state, bypassCookieToken },
      bypassCookieToken,
      history: recentWindows,
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

async function retryMaintenanceActivation(
  currentState: MaintenanceState,
  targetPhase: z.infer<typeof postSchema>["phase"],
  reason: string,
  actor: OpsActor,
) {
  if (currentState.phase !== targetPhase)
    return NextResponse.json(
      { error: "Use PATCH to change the active phase" },
      { status: 409 },
    );
  await setMaintenanceState(targetPhase, {
    reason: currentState.reason ?? reason,
    auditReason: reason,
    estimatedEnd: currentState.estimatedEnd ?? undefined,
    bypassSecret: currentState.bypassSecret ?? undefined,
    betterstackIncidentId: currentState.betterstackIncidentId,
    actor,
  });
  if (targetPhase === "OFFLINE") {
    const incomplete = await activateOffline(actor, reason);
    if (incomplete) return incomplete;
  }
  return NextResponse.json({
    ...currentState,
    bypassCookieToken: currentState.bypassSecret
      ? await signMaintenanceBypassCookie(currentState.bypassSecret)
      : null,
  });
}

/**
 * POST /api/admin/maintenance
 * Start maintenance mode.
 */
async function startMaintenance(request: NextRequest) {
  const auth = await requireOperator();
  if (auth.error) return auth.error;

  const read = await readJsonBody(request);
  if (read.error) return read.error;
  const body: unknown = read.body;

  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid request body",
        details: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }
  const { phase, reason, estimatedEnd, bypassDisputeCheck } = parsed.data;
  const estimatedEndDate = estimatedEnd ? new Date(estimatedEnd) : null;

  const targetPhase = phase;
  const currentState = await getMaintenanceState();
  const changed = await siteChanged(currentState.phase, parsed.data.expected);
  if (changed) return changed;
  const urgent = bypassDisputeCheck
    ? null
    : await urgentDisputesRefusal(estimatedEndDate);
  if (urgent) return urgent;
  const unconfirmed = offlineUnconfirmed(
    currentState.phase,
    targetPhase,
    parsed.data.confirm,
  );
  if (unconfirmed) return unconfirmed;
  if (currentState.phase !== "OFF") {
    return retryMaintenanceActivation(
      currentState,
      targetPhase,
      reason,
      auth.actor,
    );
  }
  // Random v4, not newId(): a bearer secret.
  const bypassSecret = crypto.randomUUID();
  const bypassCookieToken = await signMaintenanceBypassCookie(bypassSecret);
  const betterstackIncidentId = await commitTransition(
    targetPhase,
    {
      reason,
      estimatedEnd: estimatedEndDate?.toISOString(),
      bypassSecret,
      actor: auth.actor,
    },
    async () =>
      targetPhase === "OFFLINE" ? openOfflineIncident(reason) : null,
  );

  if (targetPhase === "OFFLINE") {
    const incomplete = await activateOffline(auth.actor, reason);
    if (incomplete) return incomplete;
  }
  return NextResponse.json({
    phase: targetPhase,
    bypassSecret,
    bypassCookieToken,
    betterstackIncidentId,
  });
}

async function recoverOfflineMaintenance(currentState: MaintenanceState) {
  if (!currentState.offlineActivatedAt)
    return NextResponse.json(
      {
        error:
          "Finish Retry Offline Setup before recovery so uncertain vendor operations are acknowledged.",
      },
      { status: 503 },
    );
  const recovery = await runPostRecovery();
  const chat = await unfreezeChannelsAfterMaintenance();
  if (
    recovery.errors.length ||
    !recovery.database ||
    !recovery.redis ||
    chat.errors.length ||
    chat.remaining
  )
    return NextResponse.json(
      {
        error: "Recovery incomplete; OFFLINE remains active",
        recovery,
        chat,
      },
      { status: 503 },
    );
  return null;
}

async function resolveOfflineIncident(state: MaintenanceState) {
  if (state.betterstackIncidentId)
    await resolveIncident(state.betterstackIncidentId);
}

/**
 * PATCH /api/admin/maintenance
 * Update maintenance phase or config (e.g., transition DEGRADED ↔ OFFLINE, update ETA).
 */
async function updateMaintenance(request: NextRequest) {
  const auth = await requireOperator();
  if (auth.error) return auth.error;

  const read = await readJsonBody(request);
  if (read.error) return read.error;
  const body: unknown = read.body;

  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid request body",
        details: parsed.error.flatten().fieldErrors,
      },
      { status: 400 },
    );
  }
  const { phase, reason, estimatedEnd, bypassDisputeCheck } = parsed.data;

  const currentState = await getMaintenanceState();
  const changed = await siteChanged(currentState.phase, parsed.data.expected);
  if (changed) return changed;
  if (currentState.phase === "OFF") {
    return NextResponse.json(
      {
        error: "No active maintenance window to update. Use POST to start one.",
      },
      { status: 400 },
    );
  }

  const currentPhase = currentState.phase;
  const targetPhase = phase ?? currentPhase;
  const unconfirmed = offlineUnconfirmed(
    currentPhase,
    targetPhase,
    parsed.data.confirm,
  );
  if (unconfirmed) return unconfirmed;
  const nextEstimatedEnd =
    estimatedEnd === undefined
      ? (currentState.estimatedEnd ?? undefined)
      : new Date(estimatedEnd).toISOString();

  const entersOffline =
    currentPhase !== MaintenancePhase.OFFLINE &&
    targetPhase === MaintenancePhase.OFFLINE;
  const leavesOffline =
    currentPhase === MaintenancePhase.OFFLINE &&
    targetPhase !== MaintenancePhase.OFFLINE;
  if (entersOffline && !bypassDisputeCheck) {
    const urgent = await urgentDisputesRefusal(
      nextEstimatedEnd ? new Date(nextEstimatedEnd) : null,
    );
    if (urgent) return urgent;
  }
  if (leavesOffline) {
    const incomplete = await recoverOfflineMaintenance(currentState);
    if (incomplete) return incomplete;
  }

  const betterstackIncidentId = await commitTransition(
    targetPhase,
    {
      reason,
      estimatedEnd: nextEstimatedEnd,
      bypassSecret: currentState.bypassSecret ?? undefined,
      betterstackIncidentId: leavesOffline
        ? null
        : currentState.betterstackIncidentId,
      actor: auth.actor,
    },
    async () => {
      if (entersOffline) return openOfflineIncident(reason);
      if (!leavesOffline) return currentState.betterstackIncidentId;
      await resolveOfflineIncident(currentState);
      return null;
    },
  );

  if (targetPhase === "OFFLINE") {
    const incomplete = await activateOffline(auth.actor, reason);
    if (incomplete) return incomplete;
  }
  return NextResponse.json({
    phase: targetPhase,
    betterstackIncidentId,
    transition: `${currentPhase} -> ${targetPhase}`,
  });
}

/**
 * DELETE /api/admin/maintenance
 * End maintenance mode (set phase=OFF).
 */
async function endMaintenance(request: NextRequest) {
  const auth = await requireOperator();
  if (auth.error) return auth.error;
  const body: unknown = await request.json().catch(() => null);
  const parsed = endSchema.safeParse(body);
  if (!parsed.success)
    return NextResponse.json(
      { error: "Provide a recovery reason between 5 and 1000 characters." },
      { status: 400 },
    );
  const currentState = await getMaintenanceState();
  const changed = await siteChanged(currentState.phase, parsed.data.expected);
  if (changed) return changed;
  if (currentState.phase === "OFF") {
    await setMaintenanceState(MaintenancePhase.OFF, {
      actor: auth.actor,
      auditReason: parsed.data.reason,
    });
    return NextResponse.json({ phase: "OFF", alreadyEnded: true });
  }
  if (currentState.phase === "OFFLINE" && !currentState.offlineActivatedAt)
    return NextResponse.json(
      {
        error:
          "Finish Retry Offline Setup before recovery so uncertain vendor operations are acknowledged.",
      },
      { status: 503 },
    );
  const recovery = await runPostRecovery();
  const chat = await unfreezeChannelsAfterMaintenance();
  if (
    !recovery.database ||
    !recovery.redis ||
    recovery.errors.length ||
    chat.errors.length ||
    chat.remaining
  ) {
    return NextResponse.json(
      {
        error:
          "Recovery incomplete; maintenance remains active. Retry recovery.",
        recovery,
        chat,
      },
      { status: 503 },
    );
  }
  await commitTransition(
    MaintenancePhase.OFF,
    { actor: auth.actor, auditReason: parsed.data.reason },
    () => resolveOfflineIncident(currentState),
  );
  return NextResponse.json({ phase: "OFF", recovery, chat });
}

async function control(
  run: () => Promise<NextResponse>,
): Promise<NextResponse> {
  const auth = await requireOperator();
  if (auth.error) return auth.error;
  // The window, its Redis mirror and the drains change only on the production deploy.
  if (!mayWriteProductionState(REDIS_KEYS.PHASE))
    return NextResponse.json(
      {
        error: "Maintenance changes run only on the production deploy.",
        code: "MAINTENANCE_PRODUCTION_ONLY",
      },
      { status: 409 },
    );
  try {
    const result = await withCronLock(
      "maintenance-control",
      { failMode: "closed", ttlMs: 120_000 },
      async () => {
        const response = await run();
        return { success: response.ok, response };
      },
    );
    return result.response;
  } catch (error) {
    if (error instanceof CronLockHeldError)
      return NextResponse.json(
        { error: "Another maintenance change is running" },
        { status: 409 },
      );
    if (error instanceof CronLockUnavailableError)
      return NextResponse.json(
        { error: "Maintenance change lock is unavailable" },
        { status: 503 },
      );
    if (error instanceof MaintenancePublishError) {
      captureThrottled("maintenance:publish", error, {
        subsystem: "maintenance",
      });
      return NextResponse.json(
        {
          error:
            "The maintenance change is saved, but the edge has not received it yet. Retry the same action to publish it.",
          code: "MAINTENANCE_PUBLISH_PENDING",
        },
        { status: 503 },
      );
    }
    captureThrottled("maintenance:control", error, {
      subsystem: "maintenance",
    });
    return NextResponse.json(
      {
        error:
          "Maintenance change is incomplete. Check the current state and retry after restoring prerequisites.",
      },
      { status: 503 },
    );
  }
}
export async function POST(request: NextRequest) {
  return control(() => startMaintenance(request));
}
export async function PATCH(request: NextRequest) {
  return control(() => updateMaintenance(request));
}
export async function DELETE(request: NextRequest) {
  return control(() => endMaintenance(request));
}
