import { useEffect, useMemo } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";

import type { EarningBucket } from "@/lib/dashboard/earnings-state";
import type { EarningRow } from "./EarningsBuckets";

interface Cursor {
  createdAt: string;
  id: string;
}
interface HistoryPage {
  rows: EarningRow[];
  nextCursor: Cursor | null;
}

/**
 * One bucket's rows older than the earnings read's last row, fetched until
 * `wanted` of them are here. The key sits under the read's own, so whatever
 * refreshes that read refreshes these, and a new last row starts them again.
 */
export function useOlderEarnings({
  consultantId,
  bucket,
  after,
  wanted,
  enabled,
}: Readonly<{
  consultantId: string;
  bucket: EarningBucket;
  after: Pick<EarningRow, "createdAt" | "id"> | undefined;
  wanted: number;
  enabled: boolean;
}>) {
  const start: Cursor | null = after
    ? { createdAt: new Date(after.createdAt).toISOString(), id: after.id }
    : null;
  const needed = enabled && start !== null && wanted > 0;
  const query = useInfiniteQuery({
    queryKey: ["consultant-earnings", consultantId, "older", bucket, start],
    initialPageParam: start,
    queryFn: async ({ pageParam, signal }): Promise<HistoryPage> => {
      const params = new URLSearchParams({ bucket, ...pageParam });
      const res = await fetch(`/api/consultant/earnings/history?${params}`, {
        signal,
      });
      if (!res.ok) throw new Error("Failed to fetch older earnings");
      return res.json();
    },
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 30_000,
    enabled: needed,
  });
  const { data, hasNextPage, isFetching, isError, fetchNextPage, refetch } =
    query;
  // A query that is not needed is not refreshed either, so its cached rows may have left the bucket.
  const rows = useMemo(
    () => (needed ? (data?.pages.flatMap((page) => page.rows) ?? []) : []),
    [needed, data],
  );
  /** Every older row is here, so the loaded rows, not the earlier count, are the total. */
  const complete = needed && data !== undefined && !hasNextPage;
  const missing = enabled && !complete && rows.length < wanted;

  useEffect(() => {
    if (missing && hasNextPage && !isFetching && !isError) void fetchNextPage();
  }, [missing, hasNextPage, isFetching, isError, fetchNextPage]);

  return {
    rows,
    complete,
    missing,
    failed: missing && isError && !isFetching,
    retry: () => void (data ? fetchNextPage() : refetch()),
  };
}
