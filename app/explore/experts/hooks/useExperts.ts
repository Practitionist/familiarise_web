"use client";

import { useInfiniteQuery, keepPreviousData } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useFreshSeed } from "@/app/explore/hooks/useFreshSeed";
import type { IExpertCardData } from "@/types/expert";
import {
  EXPERTS_PER_PAGE,
  filtersToSearchParams,
  type IExpertFilters,
} from "../utils";

const STALE_MS = 2 * 60 * 1000;

/** One page of `/api/user/experts`. */
export interface ExpertsPage {
  data: IExpertCardData[];
  meta: { total: number; page: number; limit: number; totalPages: number };
}

// Enhanced React Query fetcher function with error handling for experts
const fetchExpertsData = async (url: string): Promise<ExpertsPage> => {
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
export function useExperts(filters: IExpertFilters, firstPage?: ExpertsPage) {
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
        limit: EXPERTS_PER_PAGE.toString(),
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

      return `/api/user/experts?${params}`;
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

  const freshFirstPage = useFreshSeed(firstPage, STALE_MS);
  const isUnfiltered = filtersToSearchParams(filters) === "";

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
      "experts",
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
    queryFn: ({ pageParam = 0 }) => fetchExpertsData(getKey(pageParam)),
    getNextPageParam: (lastPage, pages) =>
      pages.length < (lastPage?.meta?.totalPages ?? 0)
        ? pages.length
        : undefined,
    initialPageParam: 0,
    initialData: () => {
      const page = isUnfiltered ? freshFirstPage() : undefined;
      return page && { pages: [page], pageParams: [0] };
    },
    placeholderData: keepPreviousData,
    staleTime: STALE_MS,
    gcTime: 10 * 60 * 1000,
    retry: 3,
    retryDelay: 3000,
  });

  const experts: IExpertCardData[] = useMemo(
    () => (data ? data.pages.flatMap((page) => page.data) : []),
    [data],
  );

  return {
    experts,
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
