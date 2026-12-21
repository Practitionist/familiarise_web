/**
 * Doubles for a suite that drives a job through `POST /api/cleanup/[job]`:
 * Sentry stays silent and no maintenance window is open.
 */

export function quietSentry(): object {
  return {
    captureException: jest.fn(),
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  };
}

export function noMaintenance(): object {
  class MaintenanceUnavailableError extends Error {}
  class MaintenanceActiveError extends Error {}
  return {
    assertNotInMaintenance: jest.fn(),
    MaintenanceUnavailableError,
    MaintenanceActiveError,
  };
}
