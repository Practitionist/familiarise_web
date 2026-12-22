import { cache } from "react";

import {
  formatServerTiming,
  runServerWork,
  startServerWork,
} from "./server-timing";

// One record per render, shared by generateMetadata and the page body.
const pageWork = cache(startServerWork);

/** Runs a page's reads so their database time lands in its `<PageTiming />`. */
export function timePageReads<T>(read: () => Promise<T>): Promise<T> {
  return runServerWork(pageWork(), read);
}

/**
 * The render's timing as a meta tag: a streamed page has sent its headers before
 * the reads finish. On a cached page it describes the render that filled the cache.
 */
export function PageTiming() {
  return (
    <meta
      name="server-timing"
      content={`${formatServerTiming(pageWork())}, app-rendered;desc="${new Date().toISOString()}"`}
    />
  );
}
