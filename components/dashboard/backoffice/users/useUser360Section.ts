"use client";

import { useQuery } from "@tanstack/react-query";
import type { z } from "zod";

import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  paymentViewHeaders,
  type PaymentViewRequest,
} from "@/lib/backoffice/payment-view-request";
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

/**
 * One User 360 tab's rows, read when the tab is first shown. With a `view`, whose opens are logged, each open reads for
 * itself and never from what an earlier one left in the cache.
 */
export function useUser360Section<S extends User360Section>(
  userId: string,
  section: S,
  {
    enabled = true,
    view,
  }: { enabled?: boolean; view?: PaymentViewRequest } = {},
) {
  return useQuery({
    queryKey: [...user360SectionKey(userId, section), view?.viewId],
    queryFn: async () =>
      readListBody(
        await fetch(
          `/api/admin/users/${encodeURIComponent(userId)}/sections/${section}`,
          { headers: view && paymentViewHeaders(view) },
        ),
        SECTION_SCHEMAS[section],
        "This section could not load.",
      ),
    enabled,
  });
}
