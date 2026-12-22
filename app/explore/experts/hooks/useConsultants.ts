"use client";

import { useInfiniteQuery, keepPreviousData } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import type { IConsultantCardData } from "@/types/consultant";
import {
  CONSULTANTS_PER_PAGE,
  filtersToSearchParams,
  type IExpertFilters,
} from "../utils";

/** One page of `/api/user/consultants`. */
export interface ConsultantsPage {
  data: IConsultantCardData[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

// Enhanced React Query fetcher function with error handling for consultants
const fetchConsultantsData = async (url: string): Promise<ConsultantsPage> => {
  const res = await fetch(url);

  if (!res.ok) {
    const error = new Error(
      "An error occurred while fetching the data.",
    ) as Error & {
      info: { message: string; [key: string]: unknown };
      status: number;
    };
    error.info = await res.json();
    error.status = res.status;
    throw error;
  }

  return res.json();
};

/** `firstPage` seeds the unfiltered list, so it needs no request of its own. */
export function useConsultants(
  filters: IExpertFilters,
  firstPage?: ConsultantsPage,
) {
  const {
    domain: selectedDomain,
    subdomain: selectedSubdomain,
    tags: selectedTags,
    experience: experienceYears,
    search: searchTerm,
    sort: sortBy,
    minPrice,
    maxPrice,
    minRating,
    companies,
    language,
    affiliationType,
    orgSlug,
  } = filters;

  const getKey = useCallback(
    (pageIndex: number) => {
      const params = new URLSearchParams({
        page: (pageIndex + 1).toString(),
        limit: CONSULTANTS_PER_PAGE.toString(),
        ...(selectedDomain && { domain: selectedDomain }),
        ...(selectedSubdomain && { subdomain: selectedSubdomain }),
        ...(experienceYears > 0 && { experience: experienceYears.toString() }),
        ...(searchTerm && { search: searchTerm }),
        sort: sortBy,
        ...(minPrice !== undefined && { minPrice: String(minPrice) }),
        ...(maxPrice !== undefined && { maxPrice: String(maxPrice) }),
        ...(minRating !== undefined && { minRating: String(minRating) }),
        ...(language && { language }),
        ...(affiliationType && { affiliationType }),
        ...(orgSlug && { orgSlug }),
      });
      // Repeated params (not comma-joined) so a literal comma in a tag/company
      // name can't corrupt the filter — must match the API's getAll() read.
      for (const tag of selectedTags) params.append("tags", tag);
      for (const company of companies) params.append("companies", company);

      return `/api/user/consultants?${params}`;
    },
    [
      selectedDomain,
      selectedSubdomain,
      selectedTags,
      experienceYears,
      searchTerm,
      sortBy,
      minPrice,
      maxPrice,
      minRating,
      companies,
      language,
      affiliationType,
      orgSlug,
    ],
  );

  const initialData =
    firstPage && filtersToSearchParams(filters) === ""
      ? { pages: [firstPage], pageParams: [0] }
      : undefined;

  const {
    data,
    error,
    fetchNextPage,
    hasNextPage,
    isLoading,
    isFetching,
    isFetchingNextPage,
    refetch,
  } = useInfiniteQuery({
    queryKey: [
      "consultants",
      selectedDomain,
      selectedSubdomain,
      selectedTags,
      experienceYears,
      searchTerm,
      sortBy,
      minPrice,
      maxPrice,
      minRating,
      companies,
      language,
      affiliationType,
      orgSlug,
    ],
    queryFn: ({ pageParam = 0 }) => fetchConsultantsData(getKey(pageParam)),
    getNextPageParam: (lastPage, pages) =>
      pages.length < (lastPage?.meta?.totalPages ?? 0)
        ? pages.length
        : undefined,
    initialPageParam: 0,
    initialData,
    placeholderData: keepPreviousData,
    staleTime: 2 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    retry: 3,
    retryDelay: 3000,
  });

  const consultants: IConsultantCardData[] = useMemo(
    () => (data ? data.pages.flatMap((page) => page.data) : []),
    [data],
  );

  return {
    consultants,
    error,
    isLoading,
    isLoadingMore: isFetchingNextPage,
    isRefetching: isFetching && !isLoading && !isFetchingNextPage,
    hasMore: hasNextPage ?? false,
    loadMore: () => fetchNextPage(),
    refresh: refetch,
    firstPageKey: getKey(0),
  };
}
