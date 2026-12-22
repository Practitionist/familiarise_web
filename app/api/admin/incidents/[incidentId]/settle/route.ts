import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { assertMoneyEffectMayRun } from "@/lib/backoffice/maintenance-gate";
import { settlePlatformIncidentForOne } from "@/scripts/appointments/settle-platform-incidents";

/** Runs the settle sweep for one incident now, under the sweep's own cron lock, and tries remedies that gave up again; it refunds every affected booking, so REFUND is typed. */
export const POST = withOpsAction(
  "incidents.declare",
  "incident.settle",
  requiredConfirmShape(TYPED_CONFIRM_WORDS.refund),
  {
    mode: "gateway",
    target: ({ params }) => ({
      kind: "PlatformIncident",
      id: params.incidentId,
    }),
    run: async ({ params }) => {
      await assertMoneyEffectMayRun("incident-settle");
      const result = await settlePlatformIncidentForOne(params.incidentId, {
        replayCapped: true,
      });
      return {
        target: { kind: "PlatformIncident", id: params.incidentId },
        correlationId: `incident:${params.incidentId}`,
        after: {
          voided: result.voided,
          remediesDone: result.remediesDone,
          deadLettered: result.deadLettered,
          settled: result.settled,
        },
        response: { result },
      };
    },
  },
  { stepUp: true },
);
