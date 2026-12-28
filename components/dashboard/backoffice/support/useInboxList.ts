"use client";

import { useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useListParams } from "@/hooks/useListParams";
import { throwSupportError } from "@/lib/support/error-copy";
import { INBOX_FILTER_KEYS } from "@/lib/support/inbox-query";
import { supportKeys } from "@/lib/support/support-keys";
import type { InboxListResponse } from "@/types/support-case";
import { useState } from "react";
import { useMediaQuery } from "@/hooks/use-media-query";

/** The inbox's address key for the case chosen in the split view. */
export const CASE_PARAM = "case";

/**
 * The inbox list the URL describes: its tab, filters, search and page. The list
 * pane and an open case read the same query, so "next case" means the next row
 * of the list the operator came from.
 */
export function useInboxList() {
  const { basePath } = useBackofficeCapability();
  const list = useListParams({ filterKeys: INBOX_FILTER_KEYS });
  const search = useSearchParams().toString();

  const query = new URLSearchParams();
  if (list.q) query.set("q", list.q);
  if (list.page > 1) query.set("page", String(list.page));
  for (const key of INBOX_FILTER_KEYS) {
    const value = list.filters[key];
    if (value) query.set(key, value);
  }
  const qs = query.toString();

  const cases = useQuery({
    queryKey: supportKeys.inboxList(qs),
    queryFn: async (): Promise<InboxListResponse> => {
      const res = await fetch(`/api/staff/support-inbox?${qs}`);
      if (!res.ok) await throwSupportError(res, "support inbox load");
      return res.json();
    },
    placeholderData: keepPreviousData,
  });

  // The chosen case belongs to the inbox's address, not to a case page's.
  const carried = new URLSearchParams(search);
  carried.delete(CASE_PARAM);
  const suffix = carried.size ? `?${carried.toString()}` : "";
  return {
    list,
    cases,
    rows: cases.data?.rows ?? [],
    inboxHref: `${basePath}/support${suffix}`,
    caseHref: (key: string) => `${basePath}/support/${key}${suffix}`,
    /** The inbox with this case chosen in the split view. */
    chosenHref: (key: string) => {
      const chosen = new URLSearchParams(carried);
      chosen.set(CASE_PARAM, key);
      return `${basePath}/support?${chosen.toString()}`;
    },
  };
}

/** Wide enough for the list and a conversation side by side; anything narrower opens the case page. */
export const SPLIT_QUERY = "(min-width: 1280px)";

const LAYOUT_KEY = "support-inbox-layout";
export type InboxLayout = "split" | "list";

function readLayout(): InboxLayout {
  try {
    return window.localStorage.getItem(LAYOUT_KEY) === "list"
      ? "list"
      : "split";
  } catch {
    return "split";
  }
}

/** Whether the screen can split, and which of Split or List the viewer keeps. */
export function useSplitView() {
  const wide = useMediaQuery(SPLIT_QUERY);
  const [layout, setLayout] = useState<InboxLayout>(readLayout);
  const choose = (next: InboxLayout) => {
    setLayout(next);
    try {
      window.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // The choice then lasts until the page is left.
    }
  };
  return { wide, layout, choose, split: wide && layout === "split" };
}
