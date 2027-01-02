import {
  renderWork,
  reportServerWork,
} from "@/lib/observability/server-timing";

/**
 * The render's timing as a meta tag: a streamed page has sent its headers before its reads finish.
 * Render it after the page has awaited them. On a cached page it describes the render that filled
 * the cache.
 */
export function PageTiming() {
  return (
    <meta
      name="server-timing"
      content={`${reportServerWork(renderWork())}, app-rendered;desc="${new Date().toISOString()}"`}
    />
  );
}
