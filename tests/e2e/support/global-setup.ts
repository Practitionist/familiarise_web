/** Runs once the servers are up: maintenance is confirmed off. */
import { REDIS_KEYS } from "../../../lib/maintenance-keys";

import { assertLocalTargets } from "./local-env";
import { runRedis } from "./redis-rest";

export default async function globalSetup(): Promise<void> {
  assertLocalTargets();
  // With no phase stored, the middleware refuses bookings and cancellations.
  await runRedis([["SET", REDIS_KEYS.PHASE, "OFF"]]);
}
