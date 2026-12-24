import {
  CalendarDays,
  Clock,
  Globe,
  Mail,
  GraduationCap,
  Repeat,
  Users,
  Video,
} from "lucide-react";
import type { ReactNode } from "react";
import type { PlanFact, PlanFactLabel } from "@/lib/explore/plan-facts";
import { FeatureItem } from "./FeatureItem";

const ICON_CLASS = "h-5 w-5";

const FACT_ICON: Record<PlanFactLabel, ReactNode> = {
  Duration: <Clock className={ICON_CLASS} />,
  Format: <Video className={ICON_CLASS} />,
  Length: <CalendarDays className={ICON_CLASS} />,
  Sessions: <Users className={ICON_CLASS} />,
  Cadence: <Repeat className={ICON_CLASS} />,
  Support: <Mail className={ICON_CLASS} />,
  Level: <GraduationCap className={ICON_CLASS} />,
  Language: <Globe className={ICON_CLASS} />,
};

/** A 1:1 plan's facts row on its detail page: one row when it fits, wrapping when not. */
export function PlanFactsGrid({
  facts,
}: Readonly<{ facts: readonly PlanFact[] }>) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-4">
      {facts.map((fact) => (
        <FeatureItem
          key={fact.label}
          icon={FACT_ICON[fact.label]}
          label={fact.label}
          value={fact.value}
        />
      ))}
    </div>
  );
}
