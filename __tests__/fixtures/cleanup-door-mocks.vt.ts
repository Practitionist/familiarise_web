/**
 * Doubles for a suite that drives a job through `POST /api/cleanup/[job]`:
 * Sentry stays silent and no maintenance window is open.
 */

import { vi } from "vitest";
export function quietSentry(): object {
  return {
    captureException: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

export function noMaintenance(): object {
  class MaintenanceUnavailableError extends Error {}
  class MaintenanceActiveError extends Error {}
  return {
    assertNotInMaintenance: vi.fn(),
    MaintenanceUnavailableError,
    MaintenanceActiveError,
  };
}
