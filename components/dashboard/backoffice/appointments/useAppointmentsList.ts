"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  TYPE_OPTIONS,
  appointmentTypeOf,
} from "@/components/dashboard/shared/staff-appointment-status";
import { useListParams } from "@/hooks/useListParams";
import { readListDateRange } from "@/lib/backoffice/list-date-range";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  DEFAULT_STAFF_APPOINTMENTS_ARGS,
  STAFF_APPOINTMENT_TABS,
  STAFF_STATUS_FILTERS,
  staffAppointmentsKey,
  staffAppointmentsPayloadSchema,
  type StaffAppointmentsListArgs,
} from "@/lib/data/staff-appointments-schema";

/** The page's tabs: the booking views, and two queues that read their own lists. */
export const APPOINTMENT_TABS = [
  "upcoming",
  "needs-decision",
  "today",
  "past",
  "cancelled",
  "all",
  "awaiting-payment",
  "recordings",
] as const;
export type AppointmentTab = (typeof APPOINTMENT_TABS)[number];
export const DEFAULT_APPOINTMENT_TAB: AppointmentTab = "upcoming";

export const APPOINTMENTS_PAGE_SIZE = 20;
export const ALL_STATUSES = "all";
export const ALL_TYPES = "all";

const FILTER_KEYS = ["tab", "type", "status", "from", "to"] as const;
const tabParam = z.enum(APPOINTMENT_TABS).catch(DEFAULT_APPOINTMENT_TAB);
const bookingTabParam = z.enum(STAFF_APPOINTMENT_TABS);
const statusParam = z.enum(STAFF_STATUS_FILTERS);
const TYPE_FILTERS = new Set(TYPE_OPTIONS.map((option) => option.value));

function requestOf(args: StaffAppointmentsListArgs): URLSearchParams {
  const params = new URLSearchParams({
    tab: args.tab,
    page: String(args.page),
    limit: String(APPOINTMENTS_PAGE_SIZE),
  });
  if (args.type !== ALL_TYPES) params.set("type", appointmentTypeOf(args.type));
  if (args.status !== ALL_STATUSES) params.set("status", args.status);
  if (args.search) params.set("search", args.search);
  if (args.from) params.set("from", args.from);
  if (args.to) params.set("to", args.to);
  if (args.sort) params.set("sort", args.sort);
  return params;
}

/**
 * The appointments list the URL describes: its tab, filters, search, day range,
 * order and page. On a queue tab the same read still answers the tab counts.
 */
export function useAppointmentsList() {
  const { basePath } = useBackofficeCapability();
  const searchParams = useSearchParams();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const tab = tabParam.parse(list.filters.tab ?? DEFAULT_APPOINTMENT_TAB);
  const bookingTab = bookingTabParam.safeParse(tab).data;
  const urlType = list.filters.type ?? ALL_TYPES;
  const type = TYPE_FILTERS.has(urlType) ? urlType : ALL_TYPES;
  const status =
    statusParam.safeParse(list.filters.status).data ?? ALL_STATUSES;
  const day = readListDateRange({
    from: list.filters.from,
    to: list.filters.to,
  });
  const sort = list.sort?.key === "when" ? list.sort.dir : null;

  const args: StaffAppointmentsListArgs = {
    page: bookingTab ? list.page : 1,
    tab: bookingTab ?? DEFAULT_STAFF_APPOINTMENTS_ARGS.tab,
    type,
    status,
    search: list.q,
    from: day.from ?? null,
    to: day.to ?? null,
    sort: bookingTab ? sort : null,
  };
  const query = useQuery({
    queryKey: staffAppointmentsKey(args),
    queryFn: async () =>
      readListBody(
        await fetch(`/api/staff/appointments?${requestOf(args)}`),
        staffAppointmentsPayloadSchema,
        "Failed to fetch appointments",
      ),
    // Tab, filters, page and search all live in the key, so each combination is its own query.
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
  });

  // The list's own params, carried onto a booking's URL and back.
  const carried = searchParams.toString();
  const suffix = carried ? `?${carried}` : "";

  return {
    list,
    tab,
    bookingTab,
    type,
    status,
    day,
    sort,
    query,
    rows: query.data?.appointments ?? [],
    filtered:
      Boolean(list.q) ||
      type !== ALL_TYPES ||
      status !== ALL_STATUSES ||
      Boolean(day.from) ||
      Boolean(day.to),
    bookingHref: (appointmentId: string) =>
      `${basePath}/appointments/${encodeURIComponent(appointmentId)}${suffix}`,
    /** A tab keeps the search and filters and starts at its own first page and order. */
    setTab: (next: string) =>
      list.setParams({
        sort: null,
        filters: { tab: next === DEFAULT_APPOINTMENT_TAB ? null : next },
      }),
    /** A search reads every booking, so a pasted id is found whatever tab it was typed on. */
    setSearch: (q: string) =>
      list.setParams(
        q.trim() && tab !== "all" ? { q, filters: { tab: "all" } } : { q },
      ),
    clear: () =>
      list.setParams({
        q: "",
        sort: null,
        filters: { type: null, status: null, from: null, to: null },
      }),
  };
}
