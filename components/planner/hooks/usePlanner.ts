"use client";

import {
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { offeringStatsQueryKey } from "@/lib/offerings/stats";

type ArchivePlanInput = { id: string; archived: boolean };

/** A 502 page or an empty 401 has no JSON; the fallback keeps a sentence. */
async function requireOk(response: Response, fallback: string) {
  if (!response.ok) {
    const errorData = await response.json().catch(() => null);
    throw new Error(errorData?.error || fallback);
  }
  return response.json();
}

/**
 * Every read an offering write can change: the planner's webinar/class
 * instances, the two 1:1 plan lists, the per-offering stats and the editor's
 * loaded offering. #1527 QA — the editor's Publish / Unpublish never touched
 * them, so the list kept a plan's old status until a reload.
 */
export function invalidateOfferingQueries(
  queryClient: QueryClient,
  expertId: string,
) {
  return Promise.all(
    [
      ["consultant-planner", expertId],
      ["consultationPlans", expertId],
      ["mentorshipPlans", expertId],
      offeringStatsQueryKey(expertId),
      ["offering-edit"],
    ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
  );
}

/**
 * The Offerings list's writes (#1494, #1527). The READ of webinar/class
 * instances lives in createExpertQueries(...).planner under
 * ["consultant-planner", expertId, scope]; every write here invalidates
 * that prefix, the two 1:1 plan lists and the per-offering stats, so the card,
 * its counts and its Delete eligibility move together. Refusals are thrown for
 * the caller (the confirm dialog shows them inline), never toasted twice.
 */
function useOfferingWrite<TInput>(
  expertId: string,
  mutationFn: (input: TInput) => Promise<{ message?: string }>,
  success: (input: TInput, result: { message?: string }) => string,
) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn,
    onSuccess: (result, input) => {
      toast({ title: success(input, result) });
      // Returned so the write settles only once the list has refetched: the
      // confirm dialog closes on a list that no longer shows a deleted card.
      return invalidateOfferingQueries(queryClient, expertId);
    },
  });
}

const PLAN_PATH = {
  consultation: "/api/plans/consultations",
  mentorship: "/api/plans/mentorships",
  webinar: "/api/plans/webinars",
  class: "/api/plans/classes",
} as const;

/** Archive or restore a plan of any family (#1494). */
export function useArchiveOffering(
  expertId: string,
  type: keyof typeof PLAN_PATH,
) {
  return useOfferingWrite<ArchivePlanInput>(
    expertId,
    async ({ id, archived }) =>
      requireOk(
        await fetch(`${PLAN_PATH[type]}/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ archived }),
        }),
        "Couldn't update this offering",
      ),
    ({ archived }) => (archived ? "Offering archived" : "Offering restored"),
  );
}

/**
 * Delete a 1:1 or mentorship PLAN, or a webinar/class SESSION instance —
 * the guarded booking routes check payments and upcoming slots (#622).
 */
const DELETE_PATH = {
  consultation: "/api/plans/consultations",
  mentorship: "/api/plans/mentorships",
  webinar: "/api/bookings/webinars",
  class: "/api/bookings/classes",
} as const;

export function useDeleteOffering(
  expertId: string,
  type: keyof typeof DELETE_PATH,
) {
  return useOfferingWrite<string>(
    expertId,
    async (id) =>
      requireOk(
        await fetch(`${DELETE_PATH[type]}/${id}`, { method: "DELETE" }),
        "Couldn't delete this offering",
      ),
    () => "Offering deleted",
  );
}

function usePlanList(
  key: "consultationPlans" | "mentorshipPlans",
  path: string,
  expertId: string,
  enabled: boolean,
) {
  return useQuery({
    queryKey: [key, expertId],
    enabled,
    queryFn: async () => {
      // The list route caps at 50; the owner arm returns drafts too (Q4).
      const response = await fetch(
        `${path}?expertId=${encodeURIComponent(expertId)}&limit=50`,
      );
      const body = await requireOk(response, "Failed to load your plans");
      return body.data;
    },
    staleTime: 2 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: 2,
  });
}

export const useConsultationPlans = (expertId: string, enabled: boolean) =>
  usePlanList("consultationPlans", PLAN_PATH.consultation, expertId, enabled);

export const useMentorshipPlans = (expertId: string, enabled: boolean) =>
  usePlanList("mentorshipPlans", PLAN_PATH.mentorship, expertId, enabled);
