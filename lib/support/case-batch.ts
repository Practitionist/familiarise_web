import prisma from "@/lib/prisma";
import { reportSentryError } from "@/lib/observability/report";
import { patchCaseAndNotify } from "@/lib/support/case-patch";
import type {
  HoldReleaseGrant,
  PatchSupportCaseInput,
} from "@/lib/support/case-service";
import type {
  InboxBatch,
  InboxBatchAction,
  InboxBatchResult,
} from "@/schemas/backoffice/support-inbox";

type CasePatch = Pick<
  PatchSupportCaseInput,
  "assignedToId" | "priority" | "status" | "note"
>;

function patchOf(action: InboxBatchAction): CasePatch {
  switch (action.type) {
    case "assign":
      return { assignedToId: action.assignedToId };
    case "priority":
      return { priority: action.priority };
    case "close":
      return { status: "CLOSED", note: action.reason };
  }
}

/**
 * Applies one inbox action to each chosen case in turn through the single-case
 * write, so every case has its own audit row and its own refusal. A case that is
 * refused or fails does not stop the ones after it.
 */
export async function runInboxBatch(
  batch: InboxBatch,
  actor: { id: string } & HoldReleaseGrant,
): Promise<InboxBatchResult[]> {
  const ids = [...new Set(batch.ids)];
  const rows = await prisma.supportCase.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { id: true, referenceNumber: true, updatedAt: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const patch = patchOf(batch.action);
  const grant = {
    actorRole: actor.actorRole,
    freshSession: actor.freshSession,
  };
  const results: InboxBatchResult[] = [];
  const failures: unknown[] = [];

  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      results.push({
        id,
        reference: null,
        ok: false,
        error: "This case no longer exists.",
      });
      continue;
    }
    try {
      // One case at a time: each write is its own transaction on a small pool.
      const result = await patchCaseAndNotify(
        {
          ...patch,
          caseId: id,
          actorId: actor.id,
          expectedUpdatedAt: row.updatedAt.toISOString(),
        },
        grant,
      );
      results.push(
        result.ok
          ? { id, reference: row.referenceNumber, ok: true }
          : {
              id,
              reference: row.referenceNumber,
              ok: false,
              error: result.error,
            },
      );
    } catch (cause) {
      failures.push(cause);
      results.push({
        id,
        reference: row.referenceNumber,
        ok: false,
        error: "Something went wrong on this case. Open it and try again.",
      });
    }
  }

  if (failures.length > 0) {
    reportSentryError(failures[0], {
      subsystem: "support",
      op: "inbox-batch",
      extra: { action: batch.action.type, failed: failures.length },
      fingerprint: ["support-inbox-batch"],
    });
  }
  return results;
}
