import { z } from "zod";

const phaseSchema = z.enum(["OFF", "DEGRADED", "OFFLINE"]);
export type MaintenancePhase = z.infer<typeof phaseSchema>;

const stateSchema = z.object({
  phase: phaseSchema,
  reason: z.string().nullable(),
  estimatedEnd: z.string().nullable(),
  bypassSecret: z.string().nullable(),
  bypassCookieToken: z.string().nullable().optional(),
});

/** `GET /api/admin/maintenance`: the current state and the last 20 windows, newest first. */
export const maintenanceStatusSchema = z.object({
  state: stateSchema,
  bypassCookieToken: z.string().nullable().optional(),
  history: z.array(
    z.object({
      id: z.string(),
      phase: phaseSchema,
      reason: z.string().nullable(),
      startedAt: z.string().nullable(),
      endedAt: z.string().nullable(),
      estimatedEnd: z.string().nullable(),
      startedBy: z.string().nullable(),
      endedBy: z.string().nullable(),
      createdAt: z.string(),
    }),
  ),
});
export type MaintenanceState = z.infer<typeof stateSchema>;
export type MaintenanceWindow = z.infer<
  typeof maintenanceStatusSchema
>["history"][number];

/** What a start, an update or an end answers; a refusal carries `error`. */
export const maintenanceChangeSchema = z.object({
  error: z.string().optional(),
  bypassSecret: z.string().nullable().optional(),
  bypassCookieToken: z.string().nullable().optional(),
  setupErrors: z.array(z.string()).optional(),
});
export type MaintenanceChange = z.infer<typeof maintenanceChangeSchema>;

/** `GET /api/admin/maintenance/preflight`. */
export const preflightSchema = z.object({
  activeCalls: z.number(),
  pendingPayments: z.number(),
  upcomingAppointments: z.number(),
  pendingPayouts: z.number(),
  openDisputes: z.number(),
  recommendation: z.enum(["SAFE", "CAUTION", "RISKY"]),
  warnings: z.array(z.string()),
  checkedAt: z.string(),
});
export type Preflight = z.infer<typeof preflightSchema>;

/** The window maintenance is running in: the one that has not ended. */
export function activeWindow(
  history: readonly MaintenanceWindow[],
): MaintenanceWindow | undefined {
  return history.find((window) => window.phase !== "OFF");
}
