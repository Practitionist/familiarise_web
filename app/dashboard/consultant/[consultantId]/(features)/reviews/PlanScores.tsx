import Link from "next/link";
import { Star } from "lucide-react";

import type { OwnPlanScore } from "@/lib/reviews-inbox";
import { NOT_ENOUGH_RATINGS, scoreProgressLabel } from "@/lib/reviews-display";

const PLAN_PATH: Record<OwnPlanScore["kind"], string> = {
  webinar: "/explore/programs/plans/webinars",
  class: "/explore/programs/plans/classes",
};

/** The score line of one plan: its published score and reviewers, or its progress to the gate. */
function PlanScore({ plan }: Readonly<{ plan: OwnPlanScore }>) {
  const progress = scoreProgressLabel(
    plan.publishedRating,
    plan.ratedReviewerCount,
  );
  if (plan.publishedRating === null) {
    return (
      <span className="text-muted-foreground">{`${NOT_ENOUGH_RATINGS} (${progress})`}</span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <Star
        aria-hidden="true"
        className="h-4 w-4 fill-amber-400 text-amber-400"
      />
      <span className="font-medium text-foreground">
        {plan.publishedRating.toFixed(1)}
      </span>
      <span className="text-muted-foreground">{progress}</span>
    </span>
  );
}

/** Each class and webinar the expert hosts, with its own score, linking to its reviews on its page. */
export function PlanScores({ plans }: Readonly<{ plans: OwnPlanScore[] }>) {
  if (plans.length === 0) return null;
  return (
    <section aria-labelledby="plan-scores-heading" className="space-y-2">
      <h2
        id="plan-scores-heading"
        className="text-sm font-semibold text-foreground"
      >
        Your classes and webinars
      </h2>
      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
        {plans.map((plan) => (
          <li
            key={`${plan.kind}:${plan.id}`}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
          >
            <Link
              href={`${PLAN_PATH[plan.kind]}/${plan.id}#reviews`}
              className="font-medium text-foreground hover:underline"
            >
              {plan.title}
            </Link>
            <PlanScore plan={plan} />
          </li>
        ))}
      </ul>
    </section>
  );
}
