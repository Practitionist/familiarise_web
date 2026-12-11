import { z } from "zod";

import { ACTIVE_PLATFORM_KEY } from "@/lib/cron/fleet-switch";
import redis from "@/lib/redis";

const storedValueSchema = z.string().nullable();

/** The fleet switch as the console shows it: the stored value and whether the scheduler runs. */
export interface FleetSwitchView {
  value: string | null;
  /** True while the key is absent or names the scheduler; any other value stands it down. */
  netlifyTickerRuns: boolean;
}

export function fleetSwitchView(value: string | null): FleetSwitchView {
  return { value, netlifyTickerRuns: value === null || value === "netlify" };
}

/** The stored fleet switch; throws when the key cannot be read. Server-only: it reads Redis. */
export async function readFleetSwitchValue(): Promise<string | null> {
  return storedValueSchema.parse(await redis.get<string>(ACTIVE_PLATFORM_KEY));
}
