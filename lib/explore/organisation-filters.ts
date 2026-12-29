import type { OrgDirectoryType } from "@prisma/client";

import {
  appendList,
  parseEnumListParam,
  parseEnumParam,
  parseNullableEnumParam,
  setIfChanged,
  type ReadonlyParams,
} from "@/lib/explore/filter-codec";
import {
  DEFAULT_ORGANISATION_FILTERS,
  ORG_BOOKABLE,
  ORG_SORT_OPTIONS,
  type IOrganisationFilters,
  type OrgSortOption,
} from "@/lib/explore/organisation-types";

export const ORG_DIRECTORY_TYPES = [
  "EXPERT_NETWORK",
  "CONSULTING_AGENCY",
  "LEARNING_INSTITUTION",
  "CORPORATE_ACADEMY",
  "OTHER",
] as const satisfies readonly OrgDirectoryType[];

export const ORG_SORT_LABEL: Record<OrgSortOption, string> = {
  best: "Recommended",
  people: "Most people",
  az: "Name, A to Z",
};

/** Sort values that addresses saved before may carry. */
const SORT_ALIASES: Record<string, OrgSortOption> = {
  nameAsc: "az",
  expertsDesc: "people",
};

const SEARCH_MAX = 100;

export function orgFiltersFromSearchParams(
  params: ReadonlyParams,
): IOrganisationFilters {
  const sort = params.get("sort");
  return {
    search: (params.get("search") ?? "").slice(0, SEARCH_MAX),
    types: parseEnumListParam(params.getAll("type"), ORG_DIRECTORY_TYPES),
    book: parseNullableEnumParam(params.get("book"), ORG_BOOKABLE),
    sort:
      SORT_ALIASES[sort ?? ""] ??
      parseEnumParam(sort, ORG_SORT_OPTIONS, "best"),
  };
}

export function orgFiltersToSearchParams(
  filters: IOrganisationFilters,
): string {
  const params = new URLSearchParams();
  setIfChanged(params, "search", filters.search, "");
  appendList(params, "type", filters.types);
  if (filters.book) params.set("book", filters.book);
  setIfChanged(params, "sort", filters.sort, DEFAULT_ORGANISATION_FILTERS.sort);
  return params.toString();
}

/** Whether anything narrows the list; a sort only reorders it. */
export function isOrgListNarrowed(filters: IOrganisationFilters): boolean {
  return (
    filters.search.trim() !== "" ||
    filters.types.length > 0 ||
    filters.book !== null
  );
}
