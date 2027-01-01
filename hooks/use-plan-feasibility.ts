import { useQuery } from "@tanstack/react-query";

import {
  planFeasibilitySchema,
  type PlanFeasibility,
} from "@/schemas/plan-feasibility";

/** A plan's room from one start, as checkout judges it; null until read, or when the read fails. */
export function usePlanFeasibility(
  planId: string,
  startsAt: string | null,
  {
    renewsMentorshipId,
    enabled = true,
  }: { renewsMentorshipId?: string; enabled?: boolean } = {},
): PlanFeasibility | null {
  const { data } = useQuery({
    queryKey: [
      "plan-feasibility",
      planId,
      startsAt,
      renewsMentorshipId ?? null,
    ],
    enabled: enabled && Boolean(planId && startsAt),
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const query = new URLSearchParams();
      if (startsAt) query.set("startsAt", startsAt);
      if (renewsMentorshipId) {
        query.set("renewsMentorshipId", renewsMentorshipId);
      }
      const params = query.toString();
      const qs = params ? `?${params}` : "";
      const response = await fetch(
        `/api/plans/mentorships/${planId}/feasibility${qs}`,
      );
      if (!response.ok) return null;
      return planFeasibilitySchema.parse(await response.json());
    },
  });
  return data ?? null;
}
