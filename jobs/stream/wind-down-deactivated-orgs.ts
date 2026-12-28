import { MeetingEndReason } from "@prisma/client";
import { z } from "zod";

import prisma from "../../lib/prisma";
import { endClosedOrganisationTeams } from "../../lib/collaborators/closed-organisation";
import type { RunFailureReporter } from "../../lib/observability/run-failures";
import {
  reportSentryError,
  type ReportOpts,
} from "../../lib/observability/report";
import { isStreamConfigured } from "../../lib/stream-client";
import { endActiveStreamVideoCalls } from "../../lib/stream/channel-administration";
import {
  ORG_STREAM_SURFACE_LIMIT,
  revokeMemberStreamAccess,
  STREAM_REVOCATION_RETRY_WINDOW_HOURS,
} from "../../lib/stream/org-access-revocation";
import { readJobCheckpoint, withCronLock } from "../../lib/cron/with-cron-lock";
import { purgeExpiredRecordingAssets } from "../../lib/stream/recording-retention";

const DAY_MS = 24 * 60 * 60 * 1000;
/** An organisation's recordings are kept this long when it set no retention of its own. */
const DEFAULT_RETENTION_DAYS = 90;
const MAX_ORGS_PER_RUN = 2;
const MAX_REMOVED_MEMBERS_PER_RUN = 10;
const MAX_RECORDINGS_PER_ORG = 10;
/** The share of a run that ends plan teams a deactivation door left, before the Stream work. */
const TEAM_ENDING_BUDGET_MS = 60_000;
const progressSchema = z.object({
  organization: z.string().nullable(),
  membership: z.string().nullable(),
});
type WindDownProgress = z.infer<typeof progressSchema>;
const STREAM_ORG_WOUND_DOWN_ACTION = "STREAM_ORG_WOUND_DOWN";
const STREAM_ORG_RETENTION_COMPLETE_ACTION = "STREAM_ORG_RETENTION_COMPLETE";

export interface WindDownDeactivatedOrgsResult {
  collaborationsEnded: number;
  orgsScanned: number;
  callsEnded: number;
  tokensRevoked: number;
  recordingsPurged: number;
  removedMembersDrained: number;
  errors: string[];
  success: boolean;
  checkpoint: string | null;
}

type DeactivatedOrgRow = {
  id: string;
  deletedAt: Date | null;
  updatedAt: Date;
  streamRecordingRetentionDays: number | null;
  auditLogs?: { action: string; createdAt: Date }[];
};

export async function windDownDeactivatedOrgs(): Promise<WindDownDeactivatedOrgsResult> {
  return withCronLock(
    "wind-down-deactivated-orgs",
    { failMode: "closed" },
    async ({ signal }) => {
      const failures = windDownFailureReporter(signal);
      try {
        return await windDownDeactivatedOrgsUnlocked(failures);
      } finally {
        failures.flush();
      }
    },
  );
}

interface WindDownFailureReporter extends RunFailureReporter {
  deadlineMs: number;
  /** The run's lease; once it aborts no further Stream call starts. */
  signal: AbortSignal;
}
function assertRunBudget(failures: WindDownFailureReporter): void {
  failures.signal.throwIfAborted();
  if (Date.now() >= failures.deadlineMs)
    throw new Error(
      "Stream wind-down time budget exhausted; unfinished work remains retryable",
    );
}
function windDownFailureReporter(signal: AbortSignal): WindDownFailureReporter {
  let count = 0;
  let first: unknown;
  let billing = false;
  let expected = true;
  let level: NonNullable<ReportOpts["level"]> = "debug";
  const levels = ["debug", "log", "info", "warning", "error", "fatal"];
  const sample: Record<string, unknown>[] = [];
  return {
    deadlineMs: Date.now() + 5 * 60 * 1000,
    signal,
    add(operation, error, context, opts) {
      count++;
      if (count === 1 || (!billing && context?.reason === "stream.billing"))
        first = error;
      billing ||= context?.reason === "stream.billing";
      expected &&= opts?.expected ?? false;
      const nextLevel = opts?.level ?? "error";
      if (levels.indexOf(nextLevel) > levels.indexOf(level)) level = nextLevel;
      if (sample.length < 10) sample.push({ ...context, operation });
    },
    flush() {
      if (!count) return;
      reportSentryError(first, {
        subsystem: "stream",
        op: "wind-down-deactivated-orgs",
        level,
        expected,
        ...(billing ? { tags: { reason: "stream.billing" } } : {}),
        fingerprint: ["stream", "wind-down-deactivated-orgs"],
        extra: { count, sample: [...sample] },
      });
      count = 0;
      first = undefined;
      billing = false;
      expected = true;
      level = "debug";
      sample.length = 0;
    },
  };
}

const DEACTIVATED_ORG_SELECT = {
  id: true,
  deletedAt: true,
  updatedAt: true,
  streamRecordingRetentionDays: true,
  auditLogs: {
    where: {
      action: {
        in: [
          "ORG_SOFT_DELETED",
          "STATUS_CHANGED",
          "DEACTIVATED",
          STREAM_ORG_WOUND_DOWN_ACTION,
        ],
      },
    },
    orderBy: { createdAt: "desc" as const },
    take: 5,
    select: { action: true, createdAt: true },
  },
};

async function loadCandidateDeactivatedOrgs(
  now: Date,
  after: string | null,
): Promise<DeactivatedOrgRow[]> {
  const freshOrgs =
    ((await prisma.organization.findMany({
      where: {
        ...(after ? { id: { gt: after } } : {}),
        AND: [
          { OR: [{ status: "DEACTIVATED" }, { deletedAt: { not: null } }] },
          {
            auditLogs: {
              none: {
                action: {
                  in: [
                    STREAM_ORG_WOUND_DOWN_ACTION,
                    STREAM_ORG_RETENTION_COMPLETE_ACTION,
                  ],
                },
              },
            },
          },
        ],
      },
      select: DEACTIVATED_ORG_SELECT,
      take: MAX_ORGS_PER_RUN,
      orderBy: { id: "asc" },
    })) as DeactivatedOrgRow[]) ?? [];

  const remainingCapacity = MAX_ORGS_PER_RUN - freshOrgs.length;
  if (remainingCapacity <= 0) {
    return freshOrgs;
  }

  const defaultRetentionCutoff = new Date(
    now.getTime() - DEFAULT_RETENTION_DAYS * DAY_MS,
  );
  const woundDownOrgs =
    ((await prisma.organization.findMany({
      where: {
        ...(after ? { id: { gt: after } } : {}),
        AND: [
          { OR: [{ status: "DEACTIVATED" }, { deletedAt: { not: null } }] },
          {
            auditLogs: {
              some: { action: STREAM_ORG_WOUND_DOWN_ACTION },
              none: { action: STREAM_ORG_RETENTION_COMPLETE_ACTION },
            },
          },
          {
            OR: [
              { deletedAt: { lte: defaultRetentionCutoff } },
              { updatedAt: { lte: defaultRetentionCutoff } },
              { streamRecordingRetentionDays: { lt: DEFAULT_RETENTION_DAYS } },
            ],
          },
        ],
      },
      select: DEACTIVATED_ORG_SELECT,
      take: remainingCapacity,
      orderBy: { id: "asc" },
    })) as DeactivatedOrgRow[]) ?? [];

  const rows = [...freshOrgs, ...woundDownOrgs];
  return rows.length === 0 && after
    ? loadCandidateDeactivatedOrgs(now, null)
    : rows;
}

async function windDownDeactivatedOrgsUnlocked(
  failures: WindDownFailureReporter,
): Promise<WindDownDeactivatedOrgsResult> {
  const saved = await readJobCheckpoint("wind-down-deactivated-orgs");
  const progress = saved
    ? progressSchema.parse(JSON.parse(saved))
    : { organization: null, membership: null };
  const result: WindDownDeactivatedOrgsResult = {
    collaborationsEnded: 0,
    orgsScanned: 0,
    callsEnded: 0,
    tokensRevoked: 0,
    recordingsPurged: 0,
    removedMembersDrained: 0,
    errors: [],
    success: true,
    checkpoint: saved,
  };

  await endTeamsLeftOver(result, failures);

  if (!isStreamConfigured()) {
    result.errors.push("Stream is not configured — nothing to do");
    result.success = false;
    return result;
  }

  const now = new Date();
  const orgs = await loadCandidateDeactivatedOrgs(now, progress.organization);

  for (const org of orgs) {
    if (failures.signal.aborted) break;
    if (Date.now() >= failures.deadlineMs) {
      result.errors.push("Organization slice deferred after time budget");
      break;
    }
    result.orgsScanned++;
    try {
      await windDownSingleOrg(org, now, result, failures);
    } catch (err) {
      result.errors.push(
        `org ${org.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    progress.organization = org.id;
  }

  try {
    await drainPendingMemberRemovals(now, result, failures, progress);
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
  }

  if (result.errors.length > 0) {
    result.success = false;
  }

  result.checkpoint = JSON.stringify(progress);
  return result;
}

/** The deactivated organisations' plan teams a door did not finish; no organisation marker hides a row from it. */
async function endTeamsLeftOver(
  result: WindDownDeactivatedOrgsResult,
  failures: WindDownFailureReporter,
): Promise<void> {
  const until = Date.now() + TEAM_ENDING_BUDGET_MS;
  try {
    const teams = await endClosedOrganisationTeams({
      outOfTime: () => failures.signal.aborted || Date.now() >= until,
      failures,
    });
    result.collaborationsEnded = teams.ended;
    if (teams.failed > 0 || teams.hasMore)
      result.errors.push("Plan teams of deactivated organisations left over");
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error));
    failures.add("wind-down-plan-teams", error);
  }
}

function resolveDeactivatedAnchor(org: DeactivatedOrgRow): Date {
  if (org.deletedAt) return org.deletedAt;
  const auditEntry = (org.auditLogs ?? []).find(
    (log) => log.action !== STREAM_ORG_WOUND_DOWN_ACTION,
  );
  if (auditEntry?.createdAt) return auditEntry.createdAt;
  const woundDownEntry = (org.auditLogs ?? []).find(
    (log) => log.action === STREAM_ORG_WOUND_DOWN_ACTION,
  );
  return woundDownEntry?.createdAt ?? org.updatedAt;
}

async function endOrgActiveVideoCalls(
  orgId: string,
  now: Date,
  result: WindDownDeactivatedOrgsResult,
  failures: WindDownFailureReporter,
): Promise<void> {
  if (!prisma.meeting?.findMany) return;
  const activeCalls = await prisma.meeting.findMany({
    where: { organizationId: orgId, endedAt: null },
    select: { id: true, streamCallId: true },
    take: ORG_STREAM_SURFACE_LIMIT + 1,
  });
  if (activeCalls.length > ORG_STREAM_SURFACE_LIMIT)
    result.errors.push(`org ${orgId} active call scan truncated`);

  // One call per delegation, so a lost lease starts no further end-call; an unended meeting stays for the next run.
  for (const call of activeCalls.slice(0, ORG_STREAM_SURFACE_LIMIT)) {
    if (failures.signal.aborted) break;
    if (Date.now() >= failures.deadlineMs) {
      result.errors.push(`org ${orgId} call slice time budget exhausted`);
      break;
    }
    const callsRes = await endActiveStreamVideoCalls([call], {
      now,
      endedReason: MeetingEndReason.ORG_DEACTIVATED,
      errorPrefix: `org ${orgId}`,
      useCircuitBreaker: true,
      failures,
      deadlineMs: failures.deadlineMs,
    });
    result.callsEnded += callsRes.callsEnded;
    result.errors.push(...callsRes.errors);
  }
}

/**
 * The organisation's chats are the chat reconciler's: its deactivation marked them,
 * and the wind-down is complete only once every row it tagged reads read-only or deleted.
 */
async function orgChatsSettled(orgId: string): Promise<boolean> {
  const open = await prisma.chatChannel.count({
    where: {
      organizationId: orgId,
      purgedAt: null,
      OR: [{ frozenAt: null }, { dirtyAt: { not: null } }],
    },
  });
  return open === 0;
}

async function purgeSingleOrgRecording(
  orgId: string,
  rec: {
    id: string;
    status: string;
    storagePath: string | null;
  },
  now: Date,
  result: WindDownDeactivatedOrgsResult,
  failures: WindDownFailureReporter,
): Promise<void> {
  assertRunBudget(failures);
  try {
    const [owned] = await prisma.recording.updateManyAndReturn({
      where: {
        id: rec.id,
        organizationId: orgId,
        status: { in: ["READY", "AVAILABLE", "EXPIRED"] },
        storagePath: rec.storagePath,
      },
      data: {
        status: "EXPIRED",
        recordingUrl: null,
        ...(rec.status === "EXPIRED"
          ? {}
          : { removedAt: now, removalReason: "RETENTION" }),
      },
      select: {
        id: true,
        storagePath: true,
        streamCallId: true,
        streamRecordingId: true,
      },
    });
    if (!owned) {
      result.errors.push(
        `org ${orgId} recording ${rec.id} changed before expiry claim; completion deferred`,
      );
      return;
    }
    const deleted = await purgeExpiredRecordingAssets(owned, failures);
    if (!deleted.success)
      throw new Error(deleted.error ?? "Recording assets remain retryable");
    result.recordingsPurged++;
  } catch (error) {
    result.errors.push(
      `org ${orgId} purge recording ${rec.id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function purgeExpiredOrgRecordings(
  org: DeactivatedOrgRow,
  now: Date,
  result: WindDownDeactivatedOrgsResult,
  orgErrorsBefore: number,
  failures: WindDownFailureReporter,
): Promise<void> {
  if (!prisma.recording?.findMany) return;
  const retentionDays =
    org.streamRecordingRetentionDays ?? DEFAULT_RETENTION_DAYS;
  const deactivatedAnchor = resolveDeactivatedAnchor(org);
  const retentionCutoff = new Date(now.getTime() - retentionDays * DAY_MS);

  const activeTransfer = await prisma.recording.findFirst({
    where: {
      organizationId: org.id,
      status: "TRANSFERRING",
    },
    select: { id: true },
  });
  if (activeTransfer)
    result.errors.push(
      `org ${org.id} has an active recording transfer; retention completion deferred`,
    );

  const expiredRecordings = await prisma.recording.findMany({
    where: {
      organizationId: org.id,
      OR: [
        { status: { in: ["READY", "AVAILABLE"] } },
        {
          status: "EXPIRED",
          OR: [
            { storagePath: { not: null } },
            { streamRecordingId: { not: null } },
            { thumbnailUrl: { not: null } },
          ],
        },
      ],
      ...(deactivatedAnchor <= retentionCutoff
        ? {}
        : { createdAt: { lte: retentionCutoff } }),
    },
    select: {
      id: true,
      status: true,
      storagePath: true,
    },
    orderBy: { updatedAt: "asc" },
    take: MAX_RECORDINGS_PER_ORG,
  });
  const purgeFull = expiredRecordings.length === MAX_RECORDINGS_PER_ORG;
  if (purgeFull)
    result.errors.push(
      `org ${org.id} recording purge slice full; retention completion deferred`,
    );

  for (const rec of expiredRecordings) {
    await purgeSingleOrgRecording(org.id, rec, now, result, failures);
  }

  if (
    deactivatedAnchor <= retentionCutoff &&
    result.errors.length === orgErrorsBefore &&
    prisma.orgAuditLog?.create
  ) {
    failures.signal.throwIfAborted();
    await prisma.orgAuditLog.create({
      data: {
        organizationId: org.id,
        category: "SYSTEM",
        action: STREAM_ORG_RETENTION_COMPLETE_ACTION,
        description:
          "Deactivated organization Stream recording retention purge completed",
        details: { completedAt: now.toISOString() },
      },
    });
  }
}

async function windDownSingleOrg(
  org: DeactivatedOrgRow,
  now: Date,
  result: WindDownDeactivatedOrgsResult,
  failures: WindDownFailureReporter,
): Promise<void> {
  const alreadyWoundDown = (org.auditLogs ?? []).some(
    (log) => log.action === STREAM_ORG_WOUND_DOWN_ACTION,
  );
  const errorsBefore = result.errors.length;

  if (!alreadyWoundDown) {
    await endOrgActiveVideoCalls(org.id, now, result, failures);
    // A lost lease may have left calls open; stop before enumeration so no marker hides them from the next run.
    failures.signal.throwIfAborted();

    if (!(await orgChatsSettled(org.id))) {
      result.errors.push(
        `org ${org.id} chats not yet read-only; completion deferred to the chat reconciler`,
      );
    }

    if (result.errors.length === errorsBefore && prisma.orgAuditLog?.create) {
      failures.signal.throwIfAborted();
      await prisma.orgAuditLog.create({
        data: {
          organizationId: org.id,
          category: "SYSTEM",
          action: STREAM_ORG_WOUND_DOWN_ACTION,
          description:
            "Deactivated organization Stream calls ended and chats read-only",
          details: { woundDownAt: now.toISOString() },
        },
      });
    }
  }

  await purgeExpiredOrgRecordings(org, now, result, errorsBefore, failures);
}

async function loadRejoinedMemberKeys(
  uniquePairs: { userId: string; organizationId: string }[],
): Promise<Set<string>> {
  const rejoinedRows =
    (await prisma.orgMembership.findMany({
      where: {
        status: { in: ["ACTIVE", "PENDING"] },
        OR: uniquePairs.map((p) => ({
          userId: p.userId,
          organizationId: p.organizationId,
        })),
      },
      select: { userId: true, organizationId: true },
    })) ?? [];
  return new Set(rejoinedRows.map((r) => `${r.userId}:${r.organizationId}`));
}

async function drainSingleRemovedMember(
  row: { userId: string; organizationId: string; updatedAt: Date },
  result: WindDownDeactivatedOrgsResult,
  failures: WindDownFailureReporter,
): Promise<void> {
  try {
    // Cut at the removal, so a re-run never revokes a token minted after it.
    const outcome = await revokeMemberStreamAccess({
      userId: row.userId,
      orgId: row.organizationId,
      failureReporter: failures,
      revokeTokensIssuedBefore: row.updatedAt,
      deadlineMs: failures.deadlineMs,
      signal: failures.signal,
    });
    if (outcome.complete) {
      result.removedMembersDrained++;
    } else {
      result.errors.push(
        `removed member ${row.userId}@${row.organizationId}: ${outcome.failures.join(", ")}`,
      );
    }
  } catch (err) {
    result.errors.push(
      `removed member ${row.userId}@${row.organizationId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    failures.add("wind-down-member-removal", err, {
      userId: row.userId,
      organizationId: row.organizationId,
    });
  }
}

async function drainPendingMemberRemovals(
  now: Date,
  result: WindDownDeactivatedOrgsResult,
  failures: WindDownFailureReporter,
  progress: WindDownProgress,
): Promise<void> {
  const windowFrom = new Date(
    now.getTime() - STREAM_REVOCATION_RETRY_WINDOW_HOURS * 3_600_000,
  );
  const readPage = (after: string | null) =>
    prisma.orgMembership.findMany({
      where: {
        status: "REMOVED",
        updatedAt: { gte: windowFrom },
        ...(after ? { id: { gt: after } } : {}),
      },
      select: { id: true, userId: true, organizationId: true, updatedAt: true },
      take: MAX_REMOVED_MEMBERS_PER_RUN,
      orderBy: { id: "asc" },
    });
  let removedRows = await readPage(progress.membership);
  if (!removedRows.length && progress.membership) {
    progress.membership = null;
    removedRows = await readPage(null);
  }
  if (!removedRows.length) {
    progress.membership = null;
    return;
  }
  const rejoinedKeys = await loadRejoinedMemberKeys(removedRows);
  for (const row of removedRows) {
    assertRunBudget(failures);
    if (!rejoinedKeys.has(`${row.userId}:${row.organizationId}`))
      await drainSingleRemovedMember(row, result, failures);
    progress.membership = row.id;
  }
}
