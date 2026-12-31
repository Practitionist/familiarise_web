"use client";

import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useChatUnreadDot } from "@/hooks/useChatUnreadDot";
import type { NavBadge } from "@/lib/dashboard/nav/types";

interface InboxCountsResponse {
  toAnswer?: number;
}

async function fetchRequestsCount(expertProfileId: string): Promise<number> {
  const params = new URLSearchParams({
    expertProfileId,
    countsOnly: "1",
  });
  const res = await fetch(`/api/bookings/inbox?${params.toString()}`);
  if (!res.ok) throw new Error("Failed to load request counts");
  const body = (await res.json()) as InboxCountsResponse;
  return body.toAnswer ?? 0;
}

/**
 * Nav badges for the personal shells, keyed by `NavItem.badgeKey`.
 * Messages: a dot while a personal direct chat is unread (both shells). Requests: rows
 * waiting on this expert's answer, not the tab totals, under the
 * inbox's query-key prefix so the inbox's invalidations refresh the badge too.
 */
export function usePersonalNavBadges(options: {
  requestsForExpertId?: string;
}): Record<string, NavBadge> {
  const messages = useChatUnreadDot() ? "dot" : undefined;
  const expertId = options.requestsForExpertId;
  const { data: requests } = useQuery({
    queryKey: ["requests-inbox", expertId, "nav-count"],
    queryFn: () => fetchRequestsCount(expertId!),
    enabled: !!expertId,
    staleTime: 60_000,
    // Refresh on return to the tab; staleTime still caps it at once a minute.
    refetchOnWindowFocus: true,
  });
  return useMemo(() => ({ messages, requests }), [messages, requests]);
}
