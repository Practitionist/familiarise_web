"use client";

import { ModerationReportStatus, ModerationReportType } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useListParams } from "@/hooks/useListParams";
import { moderationReportsPageSchema } from "@/lib/backoffice/moderation-schemas";
import { readListBody } from "@/lib/backoffice/money-list-schemas";

export const REPORTS_QUERY_KEY = ["staff-moderation-reports"] as const;
export const REPORTS_PAGE_SIZE = 20;
/** The queue the Moderation badge counts, and so the list's default view. */
export const DEFAULT_REPORT_STATUS: ModerationReportStatus = "PENDING";

const REPORT_FILTER_KEYS = ["status", "type"] as const;
const statusParam = z
  .nativeEnum(ModerationReportStatus)
  .catch(DEFAULT_REPORT_STATUS);
const typeParam = z.nativeEnum(ModerationReportType).nullable().catch(null);

/**
 * The reports list the URL describes: its status, type, search and page. The
 * Reports tab and an open report read the same query, so "next" means the next
 * row of the list the operator came from.
 */
export function useReportsList() {
  const { basePath } = useBackofficeCapability();
  const list = useListParams({ filterKeys: REPORT_FILTER_KEYS });
  const status = statusParam.parse(list.filters.status ?? undefined);
  const type = typeParam.parse(list.filters.type);

  const request = new URLSearchParams({
    status,
    page: String(list.page),
    limit: String(REPORTS_PAGE_SIZE),
  });
  if (type) request.set("type", type);
  if (list.q) request.set("search", list.q);
  const requestQuery = request.toString();

  const reports = useQuery({
    queryKey: [...REPORTS_QUERY_KEY, requestQuery],
    queryFn: async () => {
      const response = await fetch(
        `/api/staff/moderation/reports?${requestQuery}`,
      );
      return readListBody(
        response,
        moderationReportsPageSchema,
        "Failed to fetch reports",
      );
    },
    placeholderData: keepPreviousData,
  });

  // The list's own params, carried onto a report's URL and back.
  const carried = new URLSearchParams();
  if (list.q) carried.set("q", list.q);
  if (status !== DEFAULT_REPORT_STATUS) carried.set("status", status);
  if (type) carried.set("type", type);
  if (list.page > 1) carried.set("page", String(list.page));
  const suffix = carried.size > 0 ? `?${carried.toString()}` : "";

  return {
    list,
    status,
    type,
    reports,
    rows: reports.data?.reports ?? [],
    filtered: Boolean(list.q) || type !== null,
    listHref: `${basePath}/moderation${suffix}`,
    reportHref: (reportId: string) =>
      `${basePath}/moderation/reports/${encodeURIComponent(reportId)}${suffix}`,
  };
}
