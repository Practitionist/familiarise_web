"use client";

import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { OUTLINE } from "@/components/explore/details/styles";
import { hoursLong } from "@/lib/explore/plan-facts";
import type { ServiceTab } from "@/lib/explore/plan-selection";
import { planDurationText } from "@/lib/offerings/plan-length-copy";
import type { ExpertDetailData } from "../types";

interface SessionOptionsProps {
  consultationPlans: ExpertDetailData["consultationPlans"];
  mentorshipPlans: ExpertDetailData["mentorshipPlans"];
  onChoose: (tab: ServiceTab, planId: string) => void;
}

/** Every one-to-one plan; choosing one selects it in the booking panel. */
export function SessionOptions({
  consultationPlans,
  mentorshipPlans,
  onChoose,
}: Readonly<SessionOptionsProps>) {
  const { formatBuyerPrice } = useBuyerPrice();
  const options = [
    ...consultationPlans.map((plan) => ({
      tab: "consultation" as const,
      plan,
      line: `One-to-one · ${hoursLong(plan.durationInHours)}`,
    })),
    ...mentorshipPlans.map((plan) => ({
      tab: "mentorship" as const,
      plan,
      line: `Mentorship · ${planDurationText(plan)} · ${plan.totalSessions} ${plan.totalSessions === 1 ? "session" : "sessions"}`,
    })),
  ];
  if (options.length === 0) return null;

  return (
    <DetailsSection
      id="sessions"
      title="Sessions"
      intro="Every way to get time with them, one-to-one."
    >
      <ul className="grid gap-3.5 [grid-template-columns:repeat(auto-fill,minmax(min(100%,16rem),1fr))]">
        {options.map(({ tab, plan, line }) => (
          <li
            key={plan.id}
            className="flex min-w-0 flex-col justify-between gap-3 rounded-[18px] border-[1.5px] border-page-line p-5"
          >
            <div>
              <h3 className="break-words text-xl font-bold leading-snug">
                {plan.title}
              </h3>
              <p className="text-[0.9375rem] text-zinc-600">{line}</p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <b className="whitespace-nowrap font-headline text-2xl font-extrabold">
                {formatBuyerPrice(plan.pricePaise)}
              </b>
              <button
                type="button"
                className={OUTLINE}
                aria-label={`Choose ${plan.title}`}
                onClick={() => onChoose(tab, plan.id)}
              >
                Choose
              </button>
            </div>
          </li>
        ))}
      </ul>
    </DetailsSection>
  );
}
