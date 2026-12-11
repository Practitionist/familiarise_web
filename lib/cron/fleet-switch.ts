import * as z from "zod";

/** The Upstash key that names the host whose ticker runs the job fleet. */
export const ACTIVE_PLATFORM_KEY = "ops:active_cron_platform";

/**
 * The values an operator may set. `netlify` runs the Netlify ticker; any other
 * value stands it down, and `paused-prelaunch` is the pre-launch pause.
 */
export const FLEET_SWITCH_VALUES = ["netlify", "paused-prelaunch"] as const;

/** How a tick read the key; `unreadable` ran the fleet by failing open. */
export const fleetSwitchReadSchema = z.enum(["read", "absent", "unreadable"]);
export type FleetSwitchRead = z.infer<typeof fleetSwitchReadSchema>;
