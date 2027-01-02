import Link from "next/link";

import { REFUND_POLICY_COPY } from "@/lib/payments/operations/refund-policy-copy";
import {
  DetailsFrame,
  DetailsPanel,
} from "@/components/explore/details/DetailsFrame";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { MarkedList } from "@/components/explore/details/lists";
import { PhoneBar } from "@/components/explore/details/PhoneBar";
import { PRIMARY } from "@/components/explore/details/styles";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { MAX_LEARNER_RESCHEDULES } from "@/lib/booking/reschedule-caps";
import { RESCHEDULE_MIN_LEAD_HOURS } from "@/lib/booking/lead-time";
import { OUTCOME_REPORT_WINDOW_HOURS } from "@/lib/booking/misses";
import { CANCEL_FREEZE_BEFORE_START_MS } from "@/lib/booking/session-window";
import type { getConsultationPlanDetail } from "@/lib/data/plan-details";
import { consultationFacts, hoursShort } from "@/lib/explore/plan-facts";
import { expertPlanHref } from "@/lib/explore/plan-selection";
import { EXPERT_INITIATED_PCT } from "@/lib/payments/operations/cancellation-policy";
import { cn } from "@/utils/tailwind";

import {
  ExpertBand,
  firstName,
  noticeSteps,
  PanelExpert,
  PlanOpening,
  PRICE,
} from "../../../components/PersonPlanParts";
import { PlanFactsGrid } from "../../../components/PlanFactsGrid";
import {
  menuOf,
  PlanAbout,
  PlanAudience,
  PlanBefore,
  PlanIncluded,
  PlanOutcomes,
  PlanQuestions,
  planSectionsPresent,
} from "../../../components/PlanSections";
import { CallHour } from "./CallHour";

type ConsultationPlanDetail = NonNullable<
  Awaited<ReturnType<typeof getConsultationPlanDetail>>
>;

const SCALE = [
  "bg-page-deep text-white",
  "bg-page-line text-zinc-950",
  "bg-zinc-100 text-zinc-950",
];
const MOVES =
  MAX_LEARNER_RESCHEDULES === 2 ? "twice" : `${MAX_LEARNER_RESCHEDULES} times`;
const NO_FEE = "No booking fee. The total is shown before you pay.";

export function ConsultationDetails({
  plan,
}: Readonly<{ plan: ConsultationPlanDetail }>) {
  const expert = plan.expertProfile;
  const who = firstName(expert?.user?.name) ?? "your expert";
  const profileHref = expert
    ? expertPlanHref(expert.id, "consultation", plan.id)
    : "/explore/experts";
  const pickSlotHref = expert ? `${profileHref}&action=book` : profileHref;
  const minutes = Math.round(plan.durationInHours * 60);
  const session = `for one ${
    minutes < 60 ? `${minutes}-minute` : `${plan.durationInHours}-hour`
  } session`;
  const present = planSectionsPresent(plan);
  const menu = menuOf([
    { id: "about", label: "About", present: present.about },
    { id: "learn", label: "What you learn", present: present.learn },
    { id: "included", label: "Included", present: present.included },
    { id: "terms", label: "If plans change", present: true },
    { id: "questions", label: "Questions", present: present.questions },
    { id: "expert", label: "Your expert", present: Boolean(expert) },
  ]);
  const pickSlot = (
    <Link href={pickSlotHref} className={cn(PRIMARY, "mt-3 w-full")}>
      Pick a slot
    </Link>
  );
  const priceAndAction = (
    <>
      <p className={PRICE}>
        <BuyerPrice paise={plan.pricePaise} />
      </p>
      <p className="mt-1">{session}</p>
      {pickSlot}
    </>
  );
  const price = (
    <>
      {priceAndAction}
      <p className="mt-2 text-sm">{NO_FEE}</p>
    </>
  );

  return (
    <Shell palette={PALETTES.cobalt}>
      <PlanOpening
        tag="1:1 consultation"
        title={plan.title}
        subtitle={plan.subtitle}
        cover={plan.imageUrl}
        expert={expert}
        price={price}
        phonePrice={priceAndAction}
      />
      <div className={WRAP}>
        <div className="mt-9">
          <PlanFactsGrid facts={consultationFacts(plan)} />
        </div>
        <CallHour hours={plan.durationInHours} />
      </div>

      <DetailsFrame
        menu={menu}
        menuLabel="Sections of this plan"
        panel={
          <DetailsPanel id="buy" label="Pick a slot">
            {price}
            <PanelExpert
              label="Your expert"
              expert={expert}
              href={profileHref}
              trust={["Money back if your expert cancels"]}
            />
          </DetailsPanel>
        }
      >
        <PlanAbout
          title="About this consultation"
          description={plan.description}
        >
          <p className="mt-4 max-w-[34em]">
            The call isn’t recorded unless you both agree.
          </p>
        </PlanAbout>
        <PlanOutcomes items={plan.learningOutcomes} />
        <PlanAudience items={plan.targetAudience} />
        <PlanIncluded items={plan.whatsIncluded} />
        <PlanBefore title="Before the call" plan={plan} />
        <DetailsSection
          id="terms"
          title="If plans change"
          intro="What you get back for a one-to-one call, by when you cancel."
        >
          <ul className="mb-4 grid gap-1 md:grid-cols-3">
            {noticeSteps().map((step, index) => (
              <li
                key={step.when}
                className={cn("rounded-[14px] p-4", SCALE[index])}
              >
                <b className="block whitespace-nowrap font-headline text-[clamp(2.25rem,4.6vw,4rem)] font-extrabold leading-none tracking-[-0.04em]">
                  {step.pct}%
                </b>
                {step.when}
              </li>
            ))}
          </ul>
          <MarkedList
            items={[
              `If ${who} cancels, you get ${EXPERT_INITIATED_PCT}% back.`,
              `If ${who} doesn’t show up, you get a full refund once it’s confirmed, usually after a ${OUTCOME_REPORT_WINDOW_HOURS}-hour check.`,
              `You can move a call up to ${MOVES}. Under ${RESCHEDULE_MIN_LEAD_HOURS} hours ahead, ${who} has to accept the new time.`,
              `Cancelling closes ${CANCEL_FREEZE_BEFORE_START_MS / 60_000} minutes before the call.`,
              REFUND_POLICY_COPY.orgNote,
            ]}
          />
        </DetailsSection>
        <PlanQuestions faqs={plan.faqs} />
      </DetailsFrame>

      {expert && (
        <ExpertBand title="Your expert" expert={expert} href={profileHref} />
      )}
      <PhoneBar
        panelId="buy"
        price={<BuyerPrice paise={plan.pricePaise} />}
        note={`${hoursShort(plan.durationInHours)} session`}
        label="Pick a slot"
        href={pickSlotHref}
      />
    </Shell>
  );
}
