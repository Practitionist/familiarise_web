"use client";

import { useQuery } from "@tanstack/react-query";

import { parseJsonResponse } from "@/lib/fetch-helpers";
import { expertSettingsStatusSchema } from "@/schemas/expert-settings-status";

/** The hub's statuses, read afresh each time it opens; a failed read leaves the plain list. */
export function useExpertSettingsStatus(expertId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["expert-settings-status", expertId] as const,
    enabled,
    queryFn: async () =>
      parseJsonResponse(
        await fetch("/api/expert/settings-status", { cache: "no-store" }),
        expertSettingsStatusSchema,
        "Couldn't load your settings status",
      ),
    staleTime: 0,
    retry: false,
  });
}
