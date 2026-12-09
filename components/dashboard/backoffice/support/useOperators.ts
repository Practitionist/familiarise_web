"use client";

import { useQuery } from "@tanstack/react-query";

import { throwSupportError } from "@/lib/support/error-copy";
import { supportKeys } from "@/lib/support/support-keys";
import { inboxOperatorsResponseSchema } from "@/schemas/backoffice/support-inbox";

/** Every staff and admin account a case can be assigned to, for the assignee pickers. */
export function useOperators(enabled = true) {
  return useQuery({
    queryKey: supportKeys.operators(),
    enabled,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const res = await fetch("/api/staff/support-inbox/operators");
      if (!res.ok) await throwSupportError(res, "support operators load");
      return inboxOperatorsResponseSchema.parse(await res.json()).operators;
    },
  });
}
