"use client";

import { useCallback, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { reportSentryError } from "@/lib/observability/report";

const UNREAD_DOT_KEY = ["chat-unread-dot"];
const unreadSchema = z.object({ unread: z.boolean() });

async function fetchUnreadDot(): Promise<boolean> {
  const res = await fetch("/api/stream/unread");
  if (!res.ok) throw new Error("Failed to load the unread dot");
  return unreadSchema.parse(await res.json()).unread;
}

/** Whether the signed-in person has an unread personal direct chat, from our own database. */
export function useChatUnreadDot(): boolean {
  const { data } = useQuery({
    queryKey: UNREAD_DOT_KEY,
    queryFn: fetchUnreadDot,
    staleTime: 60_000,
    // Refresh on return to the tab; staleTime still caps it at once a minute.
    refetchOnWindowFocus: true,
  });
  return data ?? false;
}

/**
 * For the personal Messages pages: records that they were opened, and again if
 * the dot lights while the page is still on screen. The appointment chat sheet and an
 * organisation's Messages do not show the person's whole inbox, so neither counts.
 */
export function useMarkMessagesSeen(): void {
  const queryClient = useQueryClient();
  const unread = useChatUnreadDot();
  const marked = useRef(false);

  const markSeen = useCallback(async () => {
    // A read already in flight would put the old answer back.
    await queryClient.cancelQueries({ queryKey: UNREAD_DOT_KEY });
    queryClient.setQueryData(UNREAD_DOT_KEY, false);
    const res = await fetch("/api/stream/unread", { method: "POST" });
    if (!res.ok) throw new Error("Failed to mark Messages as seen");
  }, [queryClient]);

  useEffect(() => {
    if (marked.current && !unread) return;
    marked.current = true;
    // Left to the next read on failure: retrying here could loop.
    markSeen().catch((error: unknown) =>
      reportSentryError(error, { subsystem: "client", expected: true }),
    );
  }, [unread, markSeen]);
}
