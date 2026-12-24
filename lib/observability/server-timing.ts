import { AsyncLocalStorage } from "node:async_hooks";

import { renderMemo } from "@/lib/render-memo";

/** What one request, or one page render, spent on this function instance. */
export interface ServerWork {
  startedAt: number;
  uptimeMs: number;
  dbOperations: number;
  dbInFlight: number;
  dbBusyMs: number;
  dbBusySince: number;
}

export function startServerWork(): ServerWork {
  return {
    startedAt: performance.now(),
    uptimeMs: process.uptime() * 1000,
    dbOperations: 0,
    dbInFlight: 0,
    dbBusyMs: 0,
    dbBusySince: 0,
  };
}

const requestWork = new AsyncLocalStorage<ServerWork>();

/** One record per server render, shared by its layouts, metadata and page. Elsewhere, a throwaway. */
export const renderWork = renderMemo(startServerWork);

/**
 * Counts one Prisma operation against the request or render that issued it. Overlapping
 * operations share one wall-clock span, so a queue on the pool is not counted twice.
 */
export async function recordDbOperation<T>(run: () => Promise<T>): Promise<T> {
  const work = requestWork.getStore() ?? renderWork();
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

let instanceReported = false;

/** The work so far, in `Server-Timing` syntax. A query still running counts up to now. */
export function reportServerWork(work: ServerWork): string {
  const instance = instanceReported ? "warm" : "cold";
  instanceReported = true;
  const now = performance.now();
  const dbMs =
    work.dbBusyMs + (work.dbInFlight > 0 ? now - work.dbBusySince : 0);
  return [
    `app-instance;desc=${instance}`,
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
  const response = await requestWork.run(work, handler);
  if (response.status < 400) {
    response.headers.set(APP_TIMING_HEADER, reportServerWork(work));
  }
  return response;
}
