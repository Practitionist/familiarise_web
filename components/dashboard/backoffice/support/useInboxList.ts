"use client";

import { useSearchParams } from "next/navigation";
import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useListParams } from "@/hooks/useListParams";
import { throwSupportError } from "@/lib/support/error-copy";
import { INBOX_FILTER_KEYS } from "@/lib/support/inbox-query";
import { supportKeys } from "@/lib/support/support-keys";
import type { InboxListResponse } from "@/types/support-case";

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

  const suffix = search ? `?${search}` : "";
  return {
    list,
    cases,
    rows: cases.data?.rows ?? [],
    inboxHref: `${basePath}/support${suffix}`,
    caseHref: (key: string) => `${basePath}/support/${key}${suffix}`,
  };
}
