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
    renewsSubscriptionId,
    enabled = true,
  }: { renewsSubscriptionId?: string; enabled?: boolean } = {},
): PlanFeasibility | null {
  const { data } = useQuery({
    queryKey: [
      "plan-feasibility",
      planId,
      startsAt,
      renewsSubscriptionId ?? null,
    ],
    enabled: enabled && Boolean(planId && startsAt),
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const query = new URLSearchParams();
      if (startsAt) query.set("startsAt", startsAt);
      if (renewsSubscriptionId) {
        query.set("renewsSubscriptionId", renewsSubscriptionId);
      }
      const params = query.toString();
      const qs = params ? `?${params}` : "";
      const response = await fetch(
        `/api/plans/subscriptions/${planId}/feasibility${qs}`,
      );
      if (!response.ok) return null;
      return planFeasibilitySchema.parse(await response.json());
    },
  });
  return data ?? null;
}
