import type { PlanType } from "@/lib/supabase";

/** The `documents` folder that holds one plan's materials; erasure lists it by the plan id. */
export function planMaterialFolder(planType: PlanType, planId: string): string {
  return `plans/${planType}-plans/${planId}`;
}
