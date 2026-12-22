import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { isId } from "@/schemas/common/id";

/**
 * Dismiss one open report of a product: the report is resolved and the product
 * is left as it is. The report row records only when it was resolved; that it
 * was dismissed, by whom and why is on the audit row.
 */
export const POST = withOpsAction(
  "moderation.manage",
  "digitalProduct.report.dismiss",
  {},
  {
    mode: "tx",
    run: async (tx, { params }) => {
      if (!isId(params.reportId ?? "") || !isId(params.id ?? "")) {
        throw new OpsRefusal("NOT_FOUND", "No such report.", 404);
      }
      const now = new Date();
      const dismissed = await tx.digitalProductReport.updateMany({
        where: { id: params.reportId, productId: params.id, resolvedAt: null },
        data: { resolvedAt: now },
      });
      if (dismissed.count === 0) {
        const exists = await tx.digitalProductReport.count({
          where: { id: params.reportId, productId: params.id },
        });
        throw exists
          ? new OpsRefusal(
              "ALREADY_RESOLVED",
              "This report is already resolved.",
            )
          : new OpsRefusal("NOT_FOUND", "No such report.", 404);
      }
      return {
        target: { kind: "DigitalProductReport", id: params.reportId },
        before: { resolvedAt: null },
        after: {
          resolvedAt: now.toISOString(),
          resolution: "DISMISSED",
          productId: params.id,
        },
        response: { id: params.reportId, resolvedAt: now.toISOString() },
      };
    },
  },
);
