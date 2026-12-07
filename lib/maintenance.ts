/**
 * Maintenance Mode Library (Node.js reader & writer)
 */

import { MaintenancePhase } from "@prisma/client";
import { z } from "zod";

import prisma, { type PrismaLike } from "@/lib/prisma";
import redis from "@/lib/redis";
import {
  recordOpsAction,
  type OpsActor,
} from "@/lib/backoffice/ops-action-log";
import { REDIS_KEYS } from "@/lib/maintenance-keys";
import {
  invalidateMaintenancePhaseCache,
  withRedisDeadline,
} from "@/lib/maintenance-cron";
import { mayWriteProductionState } from "@/lib/production-state";

export interface MaintenanceState {
  phase: MaintenancePhase;
  reason: string | null;
  estimatedEnd: string | null;
  bypassSecret: string | null;
  betterstackIncidentId: string | null;
  offlineActivatedAt: string | null;
}

const OFF_STATE: MaintenanceState = {
  phase: MaintenancePhase.OFF,
  reason: null,
  estimatedEnd: null,
  bypassSecret: null,
  betterstackIncidentId: null,
  offlineActivatedAt: null,
};

/** The database owns the window; ETA is informational and never reopens traffic. */
export async function getMaintenanceState(): Promise<MaintenanceState> {
  return readPlatformWindow(prisma);
}

async function readPlatformWindow(db: PrismaLike): Promise<MaintenanceState> {
  const row = await db.maintenanceWindow.findFirst({
    where: { organizationId: null, phase: { not: MaintenancePhase.OFF } },
    orderBy: { createdAt: "desc" },
  });
  if (!row) return OFF_STATE;
  return {
    phase: row.phase,
    reason: row.reason,
    estimatedEnd: row.estimatedEnd?.toISOString() ?? null,
    bypassSecret: row.bypassSecret,
    betterstackIncidentId: row.betterstackIncidentId,
    offlineActivatedAt: row.offlineActivatedAt?.toISOString() ?? null,
  };
}

const mirrorConfigSchema = z.object({
  reason: z.string().nullable().optional(),
  estimatedEnd: z.string().nullable().optional(),
  bypassSecret: z.string().nullable().optional(),
  betterstackIncidentId: z.string().nullable().optional(),
});

function mirrorConfigOf(state: MaintenanceState) {
  return {
    reason: state.reason,
    estimatedEnd: state.estimatedEnd,
    bypassSecret: state.bypassSecret,
    betterstackIncidentId: state.betterstackIncidentId,
  };
}

/** Whether `[phase, config]` read from Redis says what the window says; OFF ignores config. */
export function mirrorMatchesWindow(
  state: MaintenanceState,
  mirror: readonly unknown[],
): boolean {
  if (mirror[0] !== state.phase) return false;
  if (state.phase === MaintenancePhase.OFF) return true;
  const raw = mirror[1];
  let parsedJson: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return false;
    }
  }
  const parsed = mirrorConfigSchema.safeParse(parsedJson);
  if (!parsed.success) return false;
  const want = mirrorConfigOf(state);
  return (Object.keys(want) as (keyof typeof want)[]).every(
    (key) => (parsed.data[key] ?? null) === want[key],
  );
}

/**
 * Copy the committed platform window to the Redis mirror the edge reads, in one
 * MSET under the transition lock, so a slower publisher cannot leave an older window there.
 */
export async function publishMaintenanceMirror(): Promise<void> {
  if (!mayWriteProductionState(REDIS_KEYS.PHASE)) return;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('platform-maintenance'))`;
    const state = await readPlatformWindow(tx);
    await withRedisDeadline(
      redis.mset({
        [REDIS_KEYS.PHASE]: state.phase,
        [REDIS_KEYS.CONFIG]: JSON.stringify(mirrorConfigOf(state)),
      }),
    );
  });
}

/**
 * Commit the platform window, then publish its Redis mirror. The window row and
 * its mirror are production state, so another deploy writes neither.
 * Every transition is audited against the operator who made it.
 */
export async function setMaintenanceState(
  phase: MaintenancePhase,
  config: {
    actor: OpsActor;
    reason?: string;
    estimatedEnd?: string;
    bypassSecret?: string;
    betterstackIncidentId?: string | null;
    auditReason?: string;
  },
): Promise<void> {
  if (!mayWriteProductionState(REDIS_KEYS.PHASE)) return;
  const estimatedEndDate =
    config.estimatedEnd && !isNaN(new Date(config.estimatedEnd).getTime())
      ? new Date(config.estimatedEnd)
      : undefined;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('platform-maintenance'))`;
    const activeWindow = await tx.maintenanceWindow.findFirst({
      where: { organizationId: null, phase: { not: MaintenancePhase.OFF } },
      orderBy: { createdAt: "desc" },
    });

    let row = activeWindow;
    if (phase === MaintenancePhase.OFF) {
      await tx.maintenanceWindow.updateMany({
        where: { organizationId: null, phase: { not: MaintenancePhase.OFF } },
        data: {
          phase: MaintenancePhase.OFF,
          endedAt: new Date(),
          endedBy: config.actor.userId,
        },
      });
    } else if (activeWindow) {
      row = await tx.maintenanceWindow.update({
        where: { id: activeWindow.id },
        data: {
          phase,
          reason: config.reason,
          estimatedEnd: estimatedEndDate,
          betterstackIncidentId: config.betterstackIncidentId,
          ...(phase !== "OFFLINE" ? { offlineActivatedAt: null } : {}),
        },
      });
    } else {
      row = await tx.maintenanceWindow.create({
        data: {
          phase,
          reason: config.reason,
          startedAt: new Date(),
          startedBy: config.actor.userId,
          estimatedEnd: estimatedEndDate,
          bypassSecret: config.bypassSecret,
          betterstackIncidentId: config.betterstackIncidentId,
        },
      });
    }
    if (row) {
      await recordOpsAction(tx, {
        actorUserId: config.actor.userId,
        actorRole: config.actor.role,
        surface: "maintenance.manage",
        action: "maintenance.transition",
        targetKind: "MaintenanceWindow",
        targetId: row.id,
        reason: config.auditReason ?? config.reason ?? "Maintenance recovery",
        before: { phase: activeWindow?.phase ?? "OFF" },
        after: { phase },
      });
    }
  });

  // A failed publish leaves the window committed: Node gates read it, and their next read rewrites the mirror.
  try {
    await publishMaintenanceMirror();
  } finally {
    invalidateMaintenancePhaseCache();
  }
}

/**
 * Read the currently-active MaintenanceWindow row scoped to a single organization.
 */
export async function getActiveOrgMaintenanceWindow(
  organizationId: string,
): Promise<{
  phase: MaintenancePhase;
  reason: string | null;
  estimatedEnd: Date | null;
} | null> {
  const row = await prisma.maintenanceWindow.findFirst({
    where: {
      organizationId,
      phase: { not: MaintenancePhase.OFF },
    },
    orderBy: { createdAt: "desc" },
    select: { phase: true, reason: true, estimatedEnd: true },
  });
  return row ?? null;
}
