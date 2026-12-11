"use client";

import { useQuery } from "@tanstack/react-query";

import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  ORG_SECTION_SCHEMAS,
  type OrgSection,
} from "@/lib/backoffice/org-detail-schemas";

/** One tab of the organisation page: its ten newest rows, read when the tab is first shown. */
export function useOrgSection<S extends OrgSection>(orgId: string, section: S) {
  return useQuery({
    queryKey: ["admin-organization", orgId, section] as const,
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/organizations/${encodeURIComponent(orgId)}/sections/${section}`,
        ),
        ORG_SECTION_SCHEMAS[section],
        "This section could not load.",
      ),
  });
}
