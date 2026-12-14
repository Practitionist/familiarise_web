import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal";
import { purgeDigitalProductSurfaces } from "@/lib/data/public-cache";
import { isId } from "@/schemas/common/id";

/**
 * Lift a takedown. Buyers can download again; the product stays archived and
 * off sale until its owner publishes it, which re-runs the publish checks. The
 * reports the takedown resolved stay resolved, and no purchase is touched.
 */
export const POST = withOpsAction(
  // Admin-only, like every other reversal of an enforcement decision.
  "users.moderate",
  "digitalProduct.restore",
  {},
  {
    mode: "tx",
    run: async (tx, { params }) => {
      const product = isId(params.id ?? "")
        ? await tx.digitalProduct.findUnique({
            where: { id: params.id },
            select: {
              takenDownAt: true,
              takedownReason: true,
              expertProfileId: true,
              slug: true,
              organization: { select: { slug: true } },
            },
          })
        : null;
      if (!product) throw new OpsRefusal("NOT_FOUND", "No such product.", 404);
      const restored = await tx.digitalProduct.updateMany({
        where: { id: params.id, takenDownAt: { not: null } },
        data: { takenDownAt: null, takedownReason: null },
      });
      if (restored.count === 0) {
        throw new OpsRefusal(
          "NOT_TAKEN_DOWN",
          "This product is not taken down.",
        );
      }
      return {
        afterCommit: () => purgeDigitalProductSurfaces(product),
        target: { kind: "DigitalProduct", id: params.id },
        before: {
          takenDownAt: product.takenDownAt?.toISOString() ?? null,
          takedownReason: product.takedownReason,
        },
        after: { takenDownAt: null },
        response: { id: params.id, takenDownAt: null },
      };
    },
  },
);
