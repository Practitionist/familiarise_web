"use client";

import { ProfileVerificationStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useListParams } from "@/hooks/useListParams";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { verificationQueuePageSchema } from "@/lib/backoffice/people-list-schemas";

export const VERIFICATION_QUERY_KEY = ["verification-queue"] as const;
export const VERIFICATION_PAGE_SIZE = 20;

const FILTER_KEYS = ["status"] as const;
const statusParam = z
  .nativeEnum(ProfileVerificationStatus)
  .nullable()
  .catch(null);

/**
 * The expert applications the URL describes: its status, search and page. With
 * no status it is the pending queue the Verification badge counts. The Experts
 * tab and an open application read the same query, so "next" means the next row
 * of the list the reviewer came from.
 */
export function useVerificationList() {
  const { basePath } = useBackofficeCapability();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const status = statusParam.parse(list.filters.status);

  const request = new URLSearchParams({
    page: String(list.page),
    limit: String(VERIFICATION_PAGE_SIZE),
  });
  if (status) request.set("status", status);
  if (list.q) request.set("search", list.q);
  const requestQuery = request.toString();

  const applications = useQuery({
    queryKey: [...VERIFICATION_QUERY_KEY, requestQuery],
    queryFn: async () => {
      const response = await fetch(`/api/admin/verification?${requestQuery}`);
      return readListBody(
        response,
        verificationQueuePageSchema,
        "Applications could not load.",
      );
    },
    placeholderData: keepPreviousData,
  });

  // The list's own params, carried onto an application's URL and back.
  const carried = new URLSearchParams();
  if (list.q) carried.set("q", list.q);
  if (status) carried.set("status", status);
  if (list.page > 1) carried.set("page", String(list.page));
  const suffix = carried.size > 0 ? `?${carried.toString()}` : "";

  return {
    list,
    status,
    applications,
    rows: applications.data?.verifications ?? [],
    filtered: Boolean(list.q) || status !== null,
    listHref: `${basePath}/verification${suffix}`,
    applicationHref: (verificationId: string) =>
      `${basePath}/verification/${encodeURIComponent(verificationId)}${suffix}`,
  };
}
