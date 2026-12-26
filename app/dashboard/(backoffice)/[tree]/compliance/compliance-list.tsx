"use client";

import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { z } from "zod";

import { FilterBar } from "@/components/dashboard/FilterBar";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import { readListBody } from "@/lib/backoffice/money-list-schemas";

export const COMPLIANCE_PAGE_SIZE = 20;

/** A compliance list page: its rows, the total behind them, and where it is. */
export const pageOf = <T extends z.ZodTypeAny>(row: T) =>
  z.object({
    data: z.array(row),
    total: z.number().int().nonnegative(),
    page: z.number().int().positive(),
    pageSize: z.number().int().positive(),
  });

/** One page of a compliance list; `url` may already carry its filter. */
export async function getPage<T extends z.ZodTypeAny>(
  url: string,
  row: T,
  page: number,
) {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(
    `${url}${sep}page=${page}&limit=${COMPLIANCE_PAGE_SIZE}`,
  );
  return readListBody(res, pageOf(row), "Failed to load");
}

const refusalSchema = z.object({ error: z.string() });

/** Sends one compliance action, asking for a fresh sign-in when the door needs one; a refusal throws with the route's own words. */
export async function postJson(
  url: string,
  body?: Record<string, unknown>,
  method: "POST" | "PATCH" = "POST",
) {
  const res = await fetchWithReauth(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (res.ok) return;
  const refusal = refusalSchema.safeParse(await res.json().catch(() => null));
  throw new Error(
    refusal.success ? refusal.data.error : "That did not go through.",
  );
}

export const ago = (iso: string) =>
  formatDistanceToNow(new Date(iso), { addSuffix: true });

/** Refreshes one compliance list and the sidebar badge that counts it. */
export function useInvalidate() {
  const queryClient = useQueryClient();
  return (key: string) => {
    void queryClient.invalidateQueries({ queryKey: [key] });
    void queryClient.invalidateQueries({ queryKey: ["backoffice-nav-counts"] });
  };
}

/** A queue opens on what the nav badge counts; History is everything decided. */
export type QueueView = "open" | "history";
const QUEUE_VIEWS: { value: QueueView; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "history", label: "History" },
];
/** The list routes' `open` parameter for each view. */
export const QUEUE_VIEW_PARAM: Record<QueueView, "1" | "0"> = {
  open: "1",
  history: "0",
};

export function QueueViewFilter({
  view,
  onChange,
}: Readonly<{ view: QueueView; onChange: (view: QueueView) => void }>) {
  return (
    <FilterBar
      selects={[
        {
          key: "view",
          label: "Show",
          value: view,
          options: QUEUE_VIEWS,
          onChange: (value) =>
            onChange(value === "history" ? "history" : "open"),
        },
      ]}
    />
  );
}
