"use client";

import { useQuery } from "@tanstack/react-query";

import {
  reconcileOverviewSchema,
  type ReconcileOverview,
} from "@/schemas/backoffice/reconciliation";

export const RECONCILE_QUERY_KEY = ["money-reconcile"] as const;

/** The latest full ledger check and whether it completed. */
export function useReconcileOverview() {
  return useQuery({
    queryKey: RECONCILE_QUERY_KEY,
    queryFn: async (): Promise<ReconcileOverview> => {
      const res = await fetch("/api/admin/reconcile");
      if (!res.ok) throw new Error("Failed to load the ledger check");
      return reconcileOverviewSchema.parse(await res.json());
    },
    staleTime: 15_000,
  });
}
