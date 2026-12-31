/**
 * POST /api/admin/erasure-requests/[id]/reject
 *
 * Admin rejects a PENDING erasure request (e.g. user is a financial obligor
 * with an open dispute). The required `reason` is stored on the row so the
 * user can see why, and on the audit row written in the same transaction.
 */

import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { clearOpeningNoticeTx } from "@/lib/compliance/erasure/notices";
import { OPEN_ERASURE_STATUSES } from "@/lib/compliance/erasure/request-completion";
import type { Tx } from "@/lib/prisma";
import { isId } from "@/schemas/common/id";

/** Why nothing was rejected, read after the conditional write matched no row. */
async function rejectRefusal(tx: Tx, id: string): Promise<OpsRefusal> {
  const current = await tx.erasureRequest.findUnique({
    where: { id },
    select: { status: true, user: { select: { erasedAt: true } } },
  });
  if (!current) return new OpsRefusal("NOT_FOUND", "Request not found", 404);
  if (!OPEN_ERASURE_STATUSES.includes(current.status)) {
    return new OpsRefusal(
      "ERASURE_REQUEST_CLOSED",
      `Request is already ${current.status}`,
    );
  }
  if (current.user && !current.user.erasedAt) {
    return new OpsRefusal(
      "ERASURE_IN_PROGRESS",
      "This erasure is already being processed, so the request can no longer be rejected.",
    );
  }
  return new OpsRefusal(
    "ERASURE_ALREADY_DONE",
    "This person's data has already been erased, so the request can no longer be rejected.",
  );
}

export const POST = withOpsAction(
  "compliance.manage",
  "erasure.reject",
  {},
  {
    mode: "tx",
    run: async (tx, { actor, body, params }) => {
      const { id } = params;
      if (!isId(id))
        throw new OpsRefusal("NOT_FOUND", "Request not found", 404);
      // One conditional write on the status alone: whoever starts the erasure claims the request by
      // moving it on, and a scrub cannot be undone, so a claimed request is never rejected.
      const [updated] = await tx.erasureRequest.updateManyAndReturn({
        where: { id, status: "PENDING", user: { erasedAt: null } },
        data: {
          status: "REJECTED",
          processedByAdminId: actor.userId,
          notes: body.reason,
          completedAt: new Date(),
        },
      });
      if (!updated) throw await rejectRefusal(tx, id);
      await clearOpeningNoticeTx(tx, id);
      return {
        target: { kind: "ErasureRequest", id },
        before: { requestStatus: "PENDING" },
        after: { requestStatus: "REJECTED", accountId: updated.userId },
        response: { request: updated },
      };
    },
  },
);
