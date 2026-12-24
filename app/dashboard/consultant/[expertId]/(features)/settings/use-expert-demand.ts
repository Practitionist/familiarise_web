"use client";

import { useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { useSession } from "@/lib/auth-client";
import { parseJsonResponse } from "@/lib/fetch-helpers";
import { expertDemandSchema } from "@/schemas/expert-demand";

const demandResponseSchema = z.object({ data: expertDemandSchema });

export const expertDemandQueryKey = (expertId: string) =>
  ["consultant-demand", expertId] as const;

/** The expert's own booking load: the demand banner and the live counts in Settings → Booking. */
export function useExpertDemand(expertId: string) {
  // Owner-only: the route refuses an operator viewing the expert.
  const ownsPage = useSession().data?.user?.expertProfileId === expertId;
  return useQuery({
    queryKey: expertDemandQueryKey(expertId),
    enabled: ownsPage,
    queryFn: async () => {
      const res = await fetch(`/api/user/consultants/${expertId}/demand`, {
        cache: "no-store",
      });
      const body = await parseJsonResponse(
        res,
        demandResponseSchema,
        "Couldn't read your booking load",
      );
      return body.data;
    },
    staleTime: 60_000,
    retry: false,
  });
}
