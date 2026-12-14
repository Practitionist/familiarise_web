"use client";

import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";

import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  ORG_SECTION_SCHEMAS,
  type OrgSection,
} from "@/lib/backoffice/org-detail-schemas";

type SectionBodies = {
  [K in OrgSection]: z.output<(typeof ORG_SECTION_SCHEMAS)[K]>;
};
/** Each section's schema typed by its body, so a section named by a type parameter keeps its own body type. */
const SECTION_SCHEMAS: { [K in OrgSection]: z.ZodType<SectionBodies[K]> } =
  ORG_SECTION_SCHEMAS;

/** One tab of the organisation page: its ten newest rows, read when the tab is first shown. */
export function useOrgSection<S extends OrgSection>(orgId: string, section: S) {
  return useQuery({
    queryKey: ["admin-organization", orgId, section] as const,
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/organizations/${encodeURIComponent(orgId)}/sections/${section}`,
        ),
        SECTION_SCHEMAS[section],
        "This section could not load.",
      ),
  });
}
