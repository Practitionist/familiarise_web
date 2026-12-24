"use client";

import { BlogSubmissionStatus } from "@prisma/client";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useListParams } from "@/hooks/useListParams";
import {
  BLOG_SUBMISSION_ENDPOINTS,
  type StaffBlogSubmissionsResponse,
} from "@/lib/blog-submissions/contract";
import { errorMessageFromBody } from "@/lib/fetch-helpers";

export const BLOG_QUEUE_QUERY_KEY = ["blog-submission-queue"] as const;
export const BLOG_QUEUE_PAGE_SIZE = 20;

const FILTER_KEYS = ["status"] as const;
const statusParam = z.nativeEnum(BlogSubmissionStatus).nullable().catch(null);

/** The queue the URL describes; with no status it is the set the sidebar badge counts. */
export function useBlogSubmissionList() {
  const { basePath } = useBackofficeCapability();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const status = statusParam.parse(list.filters.status);

  const request = new URLSearchParams({
    page: String(list.page),
    limit: String(BLOG_QUEUE_PAGE_SIZE),
  });
  if (status) request.set("status", status);
  const requestQuery = request.toString();

  const submissions = useQuery({
    queryKey: [...BLOG_QUEUE_QUERY_KEY, requestQuery],
    queryFn: async (): Promise<StaffBlogSubmissionsResponse> => {
      const res = await fetch(
        `${BLOG_SUBMISSION_ENDPOINTS.queue}?${requestQuery}`,
      );
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          errorMessageFromBody(body, "Submissions could not load."),
        );
      }
      return body as StaffBlogSubmissionsResponse;
    },
    placeholderData: keepPreviousData,
  });

  // The list's own params, carried onto a submission's URL and back.
  const carried = new URLSearchParams();
  if (status) carried.set("status", status);
  if (list.page > 1) carried.set("page", String(list.page));
  const suffix = carried.size > 0 ? `?${carried.toString()}` : "";

  return {
    list,
    status,
    submissions,
    listHref: `${basePath}/blog-submissions${suffix}`,
    submissionHref: (id: string) =>
      `${basePath}/blog-submissions/${encodeURIComponent(id)}${suffix}`,
  };
}
