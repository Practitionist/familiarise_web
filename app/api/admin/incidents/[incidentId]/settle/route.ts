import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { assertMoneyEffectMayRun } from "@/lib/backoffice/maintenance-gate";
import { settlePlatformIncidentForOne } from "@/scripts/appointments/settle-platform-incidents";

/** Runs the settle sweep for one incident now, under the sweep's own cron lock; remedies that gave up are tried again. */
export const POST = withOpsAction(
  "incidents.declare",
  "incident.settle",
  {},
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
