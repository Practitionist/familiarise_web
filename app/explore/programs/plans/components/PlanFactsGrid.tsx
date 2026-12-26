import { Facts } from "@/components/explore/details/lists";
import type { PlanFact } from "@/lib/explore/plan-facts";

/** Columns that leave no row with one fact on its own. */
const COLUMNS: Record<number, string> = {
  3: "md:grid-cols-3",
  5: "lg:grid-cols-5",
  6: "md:grid-cols-3",
};

/** A 1:1 plan's key facts on its detail page. */
export function PlanFactsGrid({
  facts,
}: Readonly<{ facts: readonly PlanFact[] }>) {
  return <Facts facts={facts} className={COLUMNS[facts.length]} />;
}
