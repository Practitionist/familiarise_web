import Link from "next/link";

import { REFUND_POLICY_COPY } from "@/lib/payments/operations/refund-policy-copy";
import {
  DetailsFrame,
  DetailsPanel,
} from "@/components/explore/details/DetailsFrame";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { PhoneBar } from "@/components/explore/details/PhoneBar";
import { PRIMARY } from "@/components/explore/details/styles";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { planTotalHours } from "@/lib/booking/entitlement";
import {
  RETURN_CAP,
  RETURN_EXTENSION_MS,
  RETURN_NOTICE_HOURS,
} from "@/lib/booking/session-return-rules";
import { CANCEL_FREEZE_BEFORE_START_MS } from "@/lib/booking/session-window";
import type { getMentorshipPlanDetail } from "@/lib/data/plan-details";
import {
  hoursLong,
  hoursShort,
  mentorshipFacts,
} from "@/lib/explore/plan-facts";
import { expertPlanHref } from "@/lib/explore/plan-selection";
import { planDurationText } from "@/lib/offerings/plan-length-copy";
import { EXPERT_INITIATED_PCT } from "@/lib/payments/operations/cancellation-policy";
import type { TrialOffer } from "@/lib/trials/plan-offer";
import { cn } from "@/utils/tailwind";

import {
  CHIP,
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
  PlanRoadmap,
  planSectionsPresent,
} from "../../../components/PlanSections";
import { MentorshipMonth } from "./MentorshipMonth";
import { trialClosedReason } from "./trial-closed-reason";
import { TrialLink, TrialTerms } from "./TrialAction";

type MentorshipPlanDetail = NonNullable<
  Awaited<ReturnType<typeof getMentorshipPlanDetail>>
>;

const NO_FEE = "No booking fee. The total is shown before you pay.";

/** The ladder as one sentence: "100% back at 24 hours or more before, …". */
const ladderSentence = () =>
  noticeSteps()
    .map(
      (step) =>
        `${step.pct}% back ${step.when.charAt(0).toLowerCase()}${step.when.slice(1)}`,
    )
    .join(", ") + ".";

function refundRows(who: string): [string, string][] {
  return [
    [
      "No session scheduled",
      "If nothing is scheduled within 48 hours of paying, you get an automatic full refund.",
    ],
    [
      "Stopping",
      "Stop any time. Sessions not yet scheduled are refunded in full.",
    ],
    ["Scheduled sessions", ladderSentence()],
    [
      "Moving a session",
      `Return up to ${RETURN_CAP} sessions to your plan with ${RETURN_NOTICE_HOURS} hours’ notice. The plan extends ${RETURN_EXTENSION_MS / 86_400_000} days for each.`,
    ],
    [
      `If ${who} cancels`,
      `${EXPERT_INITIATED_PCT}% back for what was not held.`,
    ],
    [
      `If ${who} misses one`,
      "It returns to your plan, and is refunded if unused at the end.",
    ],
    [
      "Cancelling closes",
      `${CANCEL_FREEZE_BEFORE_START_MS / 60_000} minutes before the session.`,
    ],
    ["Company bookings", REFUND_POLICY_COPY.orgNote],
  ];
}

export function MentorshipDetails({
  plan,
  fullyBooked,
  trialOffer,
}: Readonly<{
  plan: MentorshipPlanDetail;
  fullyBooked: boolean;
  /** Null when the plan offers this viewer no trial. */
  trialOffer: TrialOffer | null;
}>) {
  const expert = plan.expertProfile;
  const mentorName = expert?.user?.name ?? "This expert";
  const who = firstName(expert?.user?.name) ?? "your mentor";
  const profileHref = expert
    ? expertPlanHref(expert.id, "mentorship", plan.id)
    : "/explore/experts";
  const checkoutHref = `/checkout/plans/mentorship/${plan.id}`;
  const length = `${planDurationText(plan)} · ${hoursShort(planTotalHours(plan))} total`;
  // A fully booked mentorship says nothing about trials.
  const trial = fullyBooked ? null : trialOffer;
  const closed = trial ? trialClosedReason(trial, mentorName) : null;
  const present = planSectionsPresent(plan);
  const menu = menuOf([
    { id: "about", label: "About", present: present.about },
    {
      id: "roadmap",
      label: "Roadmap",
      present: Boolean(plan.mentorshipContents?.length),
    },
    { id: "learn", label: "What you learn", present: present.learn },
    { id: "included", label: "Included", present: present.included },
    { id: "trial", label: "Trial and refunds", present: trial === "open" },
    { id: "terms", label: "Refunds", present: trial !== "open" },
    { id: "questions", label: "Questions", present: present.questions },
    { id: "expert", label: "Your mentor", present: Boolean(expert) },
  ]);

  const amount = (
    <>
      <p className={PRICE}>
        <BuyerPrice paise={plan.pricePaise} />
      </p>
      <p className="mt-1">for {length}</p>
    </>
  );
  const start = fullyBooked ? (
    <>
      <button type="button" disabled className={cn(PRIMARY, "mt-3 w-full")}>
        Fully booked
      </button>
      <p className="mt-2 text-sm">
        {mentorName} isn’t taking new mentorship clients right now.
      </p>
    </>
  ) : (
    <Link href={checkoutHref} className={cn(PRIMARY, "mt-3 w-full")}>
      Start mentorship
    </Link>
  );

  return (
    <Shell palette={PALETTES.wine}>
      <PlanOpening
        tag="Mentorship programme"
        title={plan.title}
        subtitle={plan.subtitle}
        cover={plan.imageUrl}
        expert={expert}
        price={
          <>
            {amount}
            {start}
            {trial === "open" && (
              <TrialLink plan={plan} className="mt-3 w-full" />
            )}
            <p className="mt-2 text-sm">{NO_FEE}</p>
          </>
        }
        phonePrice={
          <>
            {amount}
            {start}
          </>
        }
      />
      <div className={WRAP}>
        <div className="mt-9">
          <PlanFactsGrid facts={mentorshipFacts(plan)} />
        </div>
        <MentorshipMonth
          sessionsPerWeek={plan.sessionsPerWeek}
          totalSessions={plan.totalSessions}
          weeks={plan.durationInWeeks ?? plan.durationInMonths * 4}
          sessionLength={hoursLong(plan.sessionDurationInHours)}
          mentor={who}
        />
      </div>

      <DetailsFrame
        menu={menu}
        menuLabel="Sections of this programme"
        panel={
          <DetailsPanel id="buy" label="Start mentorship">
            {amount}
            <p className="mt-2 flex flex-wrap gap-2">
              {plan.language && (
                <span className={cn(CHIP, "bg-white")}>{plan.language}</span>
              )}
              {trial === "open" && (
                <span className={cn(CHIP, "bg-white")}>Trial available</span>
              )}
            </p>
            {start}
            {trial === "open" && (
              <>
                <TrialLink plan={plan} className="mt-3 w-full" />
                <p className="mt-2 text-sm">
                  Pick from {mentorName}’s open times. It doesn’t start the
                  mentorship.
                </p>
              </>
            )}
            {closed && <p className="mt-3 text-sm">{closed}</p>}
            <p className="mt-2 text-sm">{NO_FEE}</p>
            <PanelExpert
              label="Your mentor"
              expert={expert}
              href={profileHref}
              trust={["Automatic refund if nothing is scheduled in 48 hours"]}
            />
          </DetailsPanel>
        }
      >
        <PlanAbout title="About this programme" description={plan.description}>
          <p className="mt-4 max-w-[34em]">
            Sessions aren’t recorded unless you both agree.
          </p>
        </PlanAbout>
        <PlanRoadmap title="Your roadmap" items={plan.mentorshipContents} />
        <PlanOutcomes items={plan.learningOutcomes} />
        <PlanAudience items={plan.targetAudience} />
        <PlanIncluded items={plan.whatsIncluded} />
        <PlanBefore title="Before you start" plan={plan} />
        {trial && (
          <DetailsSection
            id="trial"
            title={
              closed
                ? "The trial"
                : `Try ${plan.trialDurationMinutes} minutes first`
            }
          >
            {closed ? (
              <p className="max-w-[34em] text-fluid-lg">{closed}</p>
            ) : (
              <>
                <TrialTerms plan={plan} />
                <TrialLink plan={plan} solid className="mt-4" />
              </>
            )}
          </DetailsSection>
        )}
        <DetailsSection id="terms" title="Refunds and changes">
          <dl>
            {refundRows(who).map(([term, text]) => (
              <div
                key={term}
                className="grid gap-x-6 gap-y-1 border-t-[1.5px] border-page-line py-5 last:border-b-[1.5px] md:grid-cols-[11.25rem_minmax(0,1fr)]"
              >
                <dt className="font-bold">{term}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </DetailsSection>
        <PlanQuestions faqs={plan.faqs} />
      </DetailsFrame>

      {expert && (
        <ExpertBand title="Your mentor" expert={expert} href={profileHref} />
      )}
      <PhoneBar
        panelId="buy"
        price={<BuyerPrice paise={plan.pricePaise} />}
        note={length}
        label={fullyBooked ? "Fully booked" : "Start mentorship"}
        href={fullyBooked ? undefined : checkoutHref}
      />
    </Shell>
  );
}
