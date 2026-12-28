import { PALETTES } from "@/components/marketing/palettes";
import { PlanDetailSkeleton } from "../../PlanDetailSkeleton";

export default function Loading() {
  return <PlanDetailSkeleton palette={PALETTES.navy} />;
}
