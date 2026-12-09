"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { navCountsSchema, type NavCounts } from "@/lib/backoffice/queues";

/**
 * Queue counts for the nav badges, the mobile tabs and, with `detail`, the
 * Home tiles. Each count shares its predicate with the page it opens. One
 * request per view: Home asks for the detail body, whose `counts` also feed the
 * badges while it is open. Fresh on focus, a minute stale.
 */
export function useBackofficeNavCounts({
  detail = false,
}: { detail?: boolean } = {}) {
  const { tree } = useBackofficeCapability();
  return useQuery({
    queryKey: ["backoffice-nav-counts", tree, detail ? "detail" : "counts"],
    queryFn: async (): Promise<NavCounts> => {
      const query = new URLSearchParams({ tree });
      if (detail) query.set("detail", "1");
      const res = await fetch(`/api/backoffice/nav-counts?${query.toString()}`);
      if (!res.ok) throw new Error("Failed to load queue counts");
      return navCountsSchema.parse(await res.json());
    },
    // Both bodies carry `counts`, so the badges hold while the view changes.
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
  });
}
