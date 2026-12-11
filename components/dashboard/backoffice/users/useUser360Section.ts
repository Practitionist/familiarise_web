"use client";

import { useQuery } from "@tanstack/react-query";

import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  USER_360_SECTION_SCHEMAS,
  type User360Section,
} from "@/lib/backoffice/user-360-schemas";

export const user360SectionKey = (userId: string, section: User360Section) =>
  ["user-360", userId, section] as const;

/** One User 360 tab's rows, read when the tab is first shown. */
export function useUser360Section<S extends User360Section>(
  userId: string,
  section: S,
  enabled = true,
) {
  return useQuery({
    queryKey: user360SectionKey(userId, section),
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/users/${encodeURIComponent(userId)}/sections/${section}`,
        ),
        USER_360_SECTION_SCHEMAS[section],
        "This section could not load.",
      ),
    enabled,
  });
}
