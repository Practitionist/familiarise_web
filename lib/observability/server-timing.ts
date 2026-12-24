import { AsyncLocalStorage } from "node:async_hooks";

/** What one request, or one page render, spent on this function instance. */
export interface ServerWork {
  startedAt: number;
  uptimeMs: number;
  /** True for the first measured work on this instance, so its route code was still loading. */
  coldInstance: boolean;
  dbOperations: number;
  dbInFlight: number;
  dbBusyMs: number;
  dbBusySince: number;
}

const currentWork = new AsyncLocalStorage<ServerWork>();

let instanceMeasured = false;

export function startServerWork(): ServerWork {
  const coldInstance = !instanceMeasured;
  instanceMeasured = true;
  return {
    startedAt: performance.now(),
    uptimeMs: process.uptime() * 1000,
    coldInstance,
    dbOperations: 0,
    dbInFlight: 0,
    dbBusyMs: 0,
    dbBusySince: 0,
  };
}

export function runServerWork<T>(
  work: ServerWork,
  run: () => Promise<T>,
): Promise<T> {
  return currentWork.run(work, run);
}

/**
 * Counts one Prisma operation against the request that issued it. Overlapping
 * operations share one wall-clock span, so a queue on the pool is not counted twice.
 */
export function recordDbOperation<T>(run: () => Promise<T>): Promise<T> {
  const work = currentWork.getStore();
  return work ? measureDbOperation(work, run) : run();
}

async function measureDbOperation<T>(
  work: ServerWork,
  run: () => Promise<T>,
): Promise<T> {
  work.dbOperations += 1;
  if (work.dbInFlight === 0) work.dbBusySince = performance.now();
  work.dbInFlight += 1;
  try {
    return await run();
  } finally {
    work.dbInFlight -= 1;
    if (work.dbInFlight === 0) {
      work.dbBusyMs += performance.now() - work.dbBusySince;
    }
  }
}

/** The work so far, in `Server-Timing` syntax. A query still running counts up to now. */
export function formatServerTiming(work: ServerWork): string {
  const now = performance.now();
  const dbMs =
    work.dbBusyMs + (work.dbInFlight > 0 ? now - work.dbBusySince : 0);
  return [
    `app-instance;desc=${work.coldInstance ? "cold" : "warm"}`,
    `app-uptime;dur=${work.uptimeMs.toFixed(0)}`,
    `app-db;dur=${dbMs.toFixed(1)};desc="${work.dbOperations} operations"`,
    `app-total;dur=${(now - work.startedAt).toFixed(1)}`,
  ].join(", ");
}

/** Middleware writes `Server-Timing` itself and its value replaces a route's, so routes use this name. */
export const APP_TIMING_HEADER = "x-familiarise-timing";

/**
 * Times a route handler. A cached response replays the timing of the request that filled the cache.
 * A refusal or an error carries none: how much work it took can tell a caller why it was refused.
 */
export async function withServerTiming<R extends Response>(
  handler: () => Promise<R>,
): Promise<R> {
  const work = startServerWork();
  const response = await runServerWork(work, handler);
  if (response.status < 400) {
    response.headers.set(APP_TIMING_HEADER, formatServerTiming(work));
  }
  return response;
}
