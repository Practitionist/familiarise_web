"use client";

import { useCallback, useState } from "react";

/**
 * Data that arrived with the page, as React Query `initialData`, for as long as a fetched copy would
 * count as fresh. Later the query starts empty and fetches: a cleared filter must not bring back the
 * list as it was when the page loaded.
 */
export function useFreshSeed<T>(seed: T | undefined, maxAgeMs: number) {
  const [arrivedAt] = useState(() => Date.now());
  return useCallback(
    () => (Date.now() - arrivedAt < maxAgeMs ? seed : undefined),
    [arrivedAt, maxAgeMs, seed],
  );
}
