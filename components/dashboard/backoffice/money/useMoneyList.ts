"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { z } from "zod";

import { usePageWithinTotal } from "@/components/dashboard/shared/paged-list-filters";
import { useListKeyboardNav } from "@/hooks/useListKeyboardNav";
import { useListParams, type ListParams } from "@/hooks/useListParams";
import {
  readListDateRange,
  type ListDateRange,
} from "@/lib/backoffice/list-date-range";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  paymentViewHeaders,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";

export const MONEY_PAGE_SIZE = 20;

/** `page` and `limit`, as the money lists page. */
const pageAndLimit = (page: number): Record<string, string> => ({
  page: String(page),
  limit: String(MONEY_PAGE_SIZE),
});

export type MoneyListParams = ListParams<string>;

export interface MoneyListOptions<S extends z.ZodTypeAny, Row> {
  endpoint: string;
  queryKey: string;
  /** The URL's filter keys besides `from` and `to`, which every money list has. */
  filterKeys: readonly string[];
  schema: S;
  failure: string;
  /** The endpoint's filter params for what the URL holds, without paging. */
  toRequest: (list: MoneyListParams, day: ListDateRange) => URLSearchParams;
  /** The endpoint's paging params; `page` and `limit` unless it pages another way. */
  toPaging?: (page: number) => Record<string, string>;
  rowsOf: (page: z.infer<S>) => Row[];
  totalOf: (page: z.infer<S>) => number;
  /** Where Enter on a row goes. */
  rowHref: (row: Row) => string | undefined;
  enabled?: boolean;
  /** A list whose opens are logged: each open reads for itself, never from what an earlier one left in the cache. */
  view?: PaymentViewRequest;
}

/**
 * A money list whose search, filters, day range and page live in the URL: the
 * read it describes, the filter params its CSV export sends, and j, k and
 * Enter over its rows.
 */
export function useMoneyList<
  S extends z.ZodTypeAny,
  Row extends { id: string },
>(options: MoneyListOptions<S, Row>) {
  const router = useRouter();
  const list = useListParams<string>({
    filterKeys: [...options.filterKeys, "from", "to"],
  });
  const day = readListDateRange({
    from: list.filters.from ?? null,
    to: list.filters.to ?? null,
  });
  const [cursor, setCursor] = useState(-1);
  const [helpOpen, setHelpOpen] = useState(false);

  const filterParams = options.toRequest(list, day);
  const filterQuery = filterParams.toString();
  const toPaging = options.toPaging ?? pageAndLimit;
  const enabled = options.enabled ?? true;

  const { endpoint, schema, failure, view } = options;
  const query = useQuery({
    queryKey: [options.queryKey, filterQuery, list.page, view?.viewId],
    queryFn: async () => {
      const params = new URLSearchParams(filterQuery);
      for (const [key, value] of Object.entries(toPaging(list.page))) {
        params.set(key, value);
      }
      return readListBody(
        await fetch(`${endpoint}?${params}`, {
          headers: view && paymentViewHeaders(view),
        }),
        schema,
        failure,
      );
    },
    placeholderData: keepPreviousData,
    enabled,
  });
  const page: z.infer<S> | undefined = query.data;
  const rows = page ? options.rowsOf(page) : [];
  const total = page ? options.totalOf(page) : 0;

  // Only a page's own answer may clamp it, not the previous page's placeholder.
  usePageWithinTotal(
    list.page,
    list.setPage,
    query.isPlaceholderData || !page ? undefined : total,
    MONEY_PAGE_SIZE,
  );

  const index = Math.min(cursor, rows.length - 1);
  useListKeyboardNav({
    count: rows.length,
    index,
    onMove: setCursor,
    onOpen: (at) => {
      const href = options.rowHref(rows[at]);
      if (href) router.push(href);
    },
    keys: { "?": () => setHelpOpen(true) },
    enabled,
    resetKey: `${filterQuery}|${list.page}`,
  });
  const cursorRow = index >= 0 ? rows[index] : undefined;

  return {
    list,
    /** The page as the endpoint answered it; undefined until the first answer. */
    page,
    day,
    filterParams,
    rows,
    total,
    isLoading: query.isPending && !page,
    isError: query.isError && !page,
    refetch: query.refetch,
    /** The row the keyboard cursor is on; null while it is on none. */
    currentRowId: cursorRow?.id ?? null,
    helpOpen,
    setHelpOpen,
    clear: () => {
      setCursor(-1);
      list.clear();
    },
  };
}
