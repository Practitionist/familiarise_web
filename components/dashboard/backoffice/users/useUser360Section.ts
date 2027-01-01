"use client";

import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";

import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  USER_360_SECTION_SCHEMAS,
  type User360Section,
} from "@/lib/backoffice/user-360-schemas";

export const user360SectionKey = (userId: string, section: User360Section) =>
  ["user-360", userId, section] as const;

type SectionBodies = {
  [K in User360Section]: z.output<(typeof USER_360_SECTION_SCHEMAS)[K]>;
};
/** Each section's schema typed by its body, so a section named by a type parameter keeps its own body type. */
const SECTION_SCHEMAS: {
  [K in User360Section]: z.ZodType<SectionBodies[K]>;
} = USER_360_SECTION_SCHEMAS;

/** One User 360 tab's rows, read when the tab is first shown. */
export function useUser360Section<S extends User360Section>(
  userId: string,
  section: S,
  {
    enabled = true,
    headers,
  }: { enabled?: boolean; headers?: HeadersInit } = {},
) {
  return useQuery({
    queryKey: user360SectionKey(userId, section),
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/users/${encodeURIComponent(userId)}/sections/${section}`,
          { headers },
        ),
        SECTION_SCHEMAS[section],
        "This section could not load.",
      ),
    enabled,
  });
}
