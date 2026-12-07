import {
  readMaintenancePhase,
  type BlockingMaintenancePhase,
} from "@/lib/maintenance-cron";

export type MoneyEffectRefusal =
  | { code: "MAINTENANCE"; phase: BlockingMaintenancePhase; message: string }
  | { code: "MAINTENANCE_STATE_UNREADABLE"; message: string };

/**
 * Why a write whose refund or other money effect runs after its commit must
 * wait, read before that commit; null once the Postgres window reads OFF and the Redis mirror is current.
 */
export async function moneyEffectRefusal(
  caller: string,
): Promise<MoneyEffectRefusal | null> {
  // A money write needs the mirror current as well, so it waits out a Redis outage or a failed publish.
  const phase = await readMaintenancePhase(caller, {
    bypassCache: true,
    requireCurrentMirror: true,
  });
  if (phase === null)
    return {
      code: "MAINTENANCE_STATE_UNREADABLE",
      message:
        "This action can refund a payment, which is paused because the maintenance status could not be read. Try again shortly.",
    };
  if (phase === "DEGRADED" || phase === "OFFLINE")
    return {
      code: "MAINTENANCE",
      phase,
      message:
        "This action can refund a payment, which is paused during maintenance.",
    };
  return null;
}
