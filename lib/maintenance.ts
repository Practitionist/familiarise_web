/**
 * Maintenance Mode Library (Node.js reader & writer)
 */

import { MaintenancePhase } from "@prisma/client";
import * as z from "zod";

import prisma, { type PrismaLike } from "@/lib/prisma";
import { maintenanceRedis } from "@/lib/redis";
import {
  recordOpsAction,
  type OpsActor,
} from "@/lib/backoffice/ops-action-log";
import {
  MAINTENANCE_TRANSITION_ACTION,
  REDIS_KEYS,
  storedRevision,
} from "@/lib/maintenance-keys";
import {
  invalidateMaintenancePhaseCache,
  mirrorConfigOf,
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

// Raises the stored intent to this transition's revision; the edge holds money and booking
// writes closed while the published revision is below it.
const MIRROR_INTENT_SCRIPT = `-- maintenance-intent
local current = tonumber(redis.call("GET", KEYS[1]) or "0")
if tonumber(ARGV[1]) > current then redis.call("SET", KEYS[1], ARGV[1]) end
return 1`;

// Refuses only a lower revision (0), so a late write never replaces a newer transition; an equal
// one may restore a missing key. Applied: 1 when no newer intent is recorded, 2 when one is.
const MIRROR_PUBLISH_SCRIPT = `-- maintenance-mirror-publish
local current = tonumber(redis.call("GET", KEYS[3]) or "0")
if tonumber(ARGV[3]) < current then return 0 end
redis.call("MSET", KEYS[1], ARGV[1], KEYS[2], ARGV[2], KEYS[3], ARGV[3])
local intent = redis.call("GET", KEYS[4])
if not intent then return 1 end
local intended = tonumber(intent)
if intended == nil or intended > tonumber(ARGV[3]) then return 2 end
return 1`;

const revisionOf = z.object({ revision: z.number().int().positive() });

/** The newest transition's revision, from its audit row; 0 before the first. Call under the transition lock. */
async function latestRevision(db: PrismaLike): Promise<number> {
  const rows = await db.opsActionLog.findMany({
    where: {
      targetKind: "MaintenanceWindow",
      action: MAINTENANCE_TRANSITION_ACTION,
    },
    select: { after: true },
  });
  return rows.reduce((max, row) => {
    const parsed = revisionOf.safeParse(row.after);
    return parsed.success ? Math.max(max, parsed.data.revision) : max;
  }, 0);
}

/** The transition committed, but the mirror the edge reads does not hold it yet. */
export class MaintenancePublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaintenancePublishError";
  }
}

// Upstash errors echo the command, and the config carries the bypass secret.
async function mirrorCall<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new Error(
      `Maintenance mirror ${what} failed (${error instanceof Error ? error.name : "unknown error"})`,
    );
  }
}

/**
 * Copy the committed platform window to the Redis mirror the edge reads, with the newest
 * transition's revision, both read under the transition lock. The script refuses a lower
 * revision than the stored one, so a copy that lands late cannot replace a newer transition.
 */
export async function publishMaintenanceMirror(): Promise<{
  phase: MaintenancePhase;
  revision: number;
  applied: boolean;
  /** Applied, and no newer transition had recorded its intent when the script ran. */
  current: boolean;
} | null> {
  if (!mayWriteProductionState(REDIS_KEYS.PHASE)) return null;
  const { state, revision } = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('platform-maintenance'))`;
    return {
      state: await readPlatformWindow(tx),
      revision: await latestRevision(tx),
    };
  });
  const outcome = await mirrorCall("write", () =>
    maintenanceRedis.eval(
      MIRROR_PUBLISH_SCRIPT,
      [
        REDIS_KEYS.PHASE,
        REDIS_KEYS.CONFIG,
        REDIS_KEYS.REVISION,
        REDIS_KEYS.INTENT,
      ],
      [state.phase, JSON.stringify(mirrorConfigOf(state)), String(revision)],
    ),
  );
  return {
    phase: state.phase,
    revision,
    applied: outcome === 1 || outcome === 2,
    current: outcome === 1,
  };
}

/**
 * Commit the platform window, then publish its Redis mirror. The window row and
 * its mirror are production state, so another deploy writes neither.
 * Every transition is audited against the operator who made it. Any other throw
 * means nothing committed; MaintenancePublishError means the window committed.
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
    // A counter, not a clock, above every revision Postgres or Redis holds, since a restore
    // can drop the newest audit rows while Redis keeps what they published.
    const [mirrorRevision, mirrorIntent] = await mirrorCall("read", () =>
      maintenanceRedis.mget<unknown[]>(REDIS_KEYS.REVISION, REDIS_KEYS.INTENT),
    );
    const revision =
      Math.max(
        await latestRevision(tx),
        storedRevision(mirrorRevision),
        storedRevision(mirrorIntent),
      ) + 1;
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
    // An OFF with no active window still takes a revision, so it can republish OFF over a
    // mirror that a restore left ahead.
    await recordOpsAction(tx, {
      actorUserId: config.actor.userId,
      actorRole: config.actor.role,
      surface: "maintenance.manage",
      action: MAINTENANCE_TRANSITION_ACTION,
      targetKind: "MaintenanceWindow",
      targetId: row?.id ?? "platform",
      reason: config.auditReason ?? config.reason ?? "Maintenance recovery",
      before: { phase: activeWindow?.phase ?? "OFF" },
      after: { phase, revision },
    });
    // Last before commit: if Redis cannot record the intent, the transition rolls back.
    await mirrorCall("intent", () =>
      maintenanceRedis.eval(
        MIRROR_INTENT_SCRIPT,
        [REDIS_KEYS.INTENT],
        [String(revision)],
      ),
    );
  });

  // A failed publish leaves the window committed and the intent ahead: the edge holds money and
  // booking writes closed, Node gates read the window, and a retry or a Node read republishes.
  let published: Awaited<ReturnType<typeof publishMaintenanceMirror>>;
  try {
    published = await publishMaintenanceMirror();
  } catch (error) {
    throw new MaintenancePublishError(
      error instanceof Error
        ? error.message
        : "Maintenance mirror write failed",
    );
  } finally {
    invalidateMaintenancePhaseCache();
  }
  if (published && !published.applied)
    throw new MaintenancePublishError(
      `Maintenance mirror holds a revision above ${published.revision}; retry the maintenance control`,
    );
  if (published && !published.current)
    throw new MaintenancePublishError(
      `Maintenance mirror is behind an intent above ${published.revision}; retry the maintenance control`,
    );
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
