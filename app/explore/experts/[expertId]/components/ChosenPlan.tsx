"use client";

import Image from "next/image";
import Link from "next/link";
import { Check } from "lucide-react";
import type { PlanLevel } from "@prisma/client";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { Fold, MarkedList } from "@/components/explore/details/lists";
import {
  LIST_HEADING,
  PRIMARY,
  SUBTITLE,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import {
  consultationFacts,
  hoursLong,
  mentorshipFacts,
} from "@/lib/explore/plan-facts";
import type { ServiceTab } from "@/lib/explore/plan-selection";
import { planDurationText } from "@/lib/offerings/plan-length-copy";

interface PlanBase {
  id: string;
  title: string;
  subtitle?: string | null;
  description?: string | null;
  imageUrl?: string | null;
  pricePaise: number;
  language?: string | null;
  level?: PlanLevel | null;
  learningOutcomes?: readonly string[] | null;
  whatsIncluded?: readonly string[] | null;
  targetAudience?: readonly string[] | null;
}

export interface ChosenConsultationPlan extends PlanBase {
  durationInHours: number;
}

interface RoadmapItem {
  id: string;
  title: string;
  description?: string | null;
  order: number;
  hoursAllotted?: number | null;
}

export interface ChosenMentorshipPlan extends PlanBase {
  durationInMonths: number;
  durationInWeeks?: number | null;
  sessionsPerWeek: number;
  sessionDurationInHours: number;
  totalSessions: number;
  trialEnabled?: boolean | null;
  trialPricePaise?: number | null;
  trialDurationMinutes?: number | null;
  mentorshipContents?: readonly RoadmapItem[] | null;
}

export interface ChosenPlanProps {
  consultationPlans: readonly ChosenConsultationPlan[];
  mentorshipPlans: readonly ChosenMentorshipPlan[];
  /** The kind and plan chosen in the booking panel. */
  kind: ServiceTab;
  planId: string;
}

interface PlanDetails {
  plan: PlanBase;
  line: string;
  facts: readonly { label: string; value: string }[];
  detailHref: string;
  contents: readonly RoadmapItem[];
}

/** Each list shows this many items, then a count of the rest. */
const PREVIEW_COUNT = 4;

const filled = (items?: readonly string[] | null) =>
  (items ?? []).map((item) => item.trim()).filter(Boolean);

function consultationDetails(plan: ChosenConsultationPlan): PlanDetails {
  return {
    plan,
    line: `One-to-one · ${hoursLong(plan.durationInHours)}`,
    facts: [
      ...consultationFacts(plan),
      { label: "Recording", value: "Only if you both agree" },
    ],
    detailHref: `/explore/programs/plans/consultations/${plan.id}`,
    contents: [],
  };
}

function mentorshipDetails(
  plan: ChosenMentorshipPlan,
  formatPrice: (paise: number) => string,
): PlanDetails {
  const trial = [
    plan.trialPricePaise ? formatPrice(plan.trialPricePaise) : "Free",
    plan.trialDurationMinutes && `${plan.trialDurationMinutes} min`,
  ];
  return {
    plan,
    line: `Mentorship · ${planDurationText(plan)} · ${plan.totalSessions} session${plan.totalSessions === 1 ? "" : "s"}`,
    facts: [
      ...mentorshipFacts(plan),
      ...(plan.trialEnabled
        ? [{ label: "Trial", value: trial.filter(Boolean).join(", ") }]
        : []),
    ],
    detailHref: `/explore/programs/plans/mentorships/${plan.id}`,
    contents: plan.mentorshipContents ?? [],
  };
}

/** "+N more" (or "+N more sessions"), linking to the plan page that lists them all. */
function MoreLink({
  remaining,
  noun,
  href,
}: Readonly<{ remaining: number; noun?: string; href: string }>) {
  if (remaining <= 0) return null;
  return (
    <Link href={href} className={TEXT_LINK}>
      +{remaining} more{noun ? ` ${noun}` : ""}
    </Link>
  );
}

function BulletBlock({
  heading,
  items,
  mark,
  detailHref,
}: Readonly<{
  heading: string;
  mark: "arrow" | "tick";
  items: readonly string[];
  detailHref: string;
}>) {
  if (items.length === 0) return null;
  return (
    <div>
      <h4 className={`${LIST_HEADING} mb-3`}>{heading}</h4>
      <MarkedList items={items.slice(0, PREVIEW_COUNT)} mark={mark} />
      <MoreLink remaining={items.length - PREVIEW_COUNT} href={detailHref} />
    </div>
  );
}

function RoadmapPreview({
  contents,
  detailHref,
}: Readonly<{ contents: readonly RoadmapItem[]; detailHref: string }>) {
  if (contents.length === 0) return null;
  return (
    <Fold
      title={`Roadmap (${contents.length} session${contents.length === 1 ? "" : "s"})`}
    >
      <ol>
        {contents.slice(0, PREVIEW_COUNT).map((item) => (
          <li
            key={item.id}
            className="border-t-[1.5px] border-page-line py-3 first:border-t-0"
          >
            <p className="text-sm text-zinc-600">
              <span>Session {item.order}</span>
              {item.hoursAllotted ? (
                <span> · {item.hoursAllotted}h</span>
              ) : null}
            </p>
            <p className="break-words font-bold">{item.title}</p>
            {item.description && (
              <p className="line-clamp-2 text-sm text-zinc-600">
                {item.description}
              </p>
            )}
          </li>
        ))}
      </ol>
      <MoreLink
        remaining={contents.length - PREVIEW_COUNT}
        noun="sessions"
        href={detailHref}
      />
    </Fold>
  );
}

/**
 * The plan chosen in the booking panel, in the panel's own colour and read from
 * the plan's own fields only. Nothing when no one-to-one plan is chosen.
 */
export function ChosenPlan({
  consultationPlans,
  mentorshipPlans,
  kind,
  planId,
}: Readonly<ChosenPlanProps>) {
  const { formatBuyerPrice, formatBuyerPriceLabel } = useBuyerPrice();
  const consultation = consultationPlans.find((plan) => plan.id === planId);
  const mentorship = mentorshipPlans.find((plan) => plan.id === planId);
  let details: PlanDetails | null = null;
  if (kind === "consultation" && consultation) {
    details = consultationDetails(consultation);
  } else if (kind === "mentorship" && mentorship) {
    details = mentorshipDetails(mentorship, formatBuyerPriceLabel);
  }
  if (!details) return null;
  const { plan, line, facts, detailHref, contents } = details;
  const description = plan.description?.trim();
  const promises = [
    "Profile and documents reviewed",
    "Secure payment",
    kind === "consultation"
      ? "Money back if your expert cancels"
      : "Unscheduled sessions refunded in full",
  ];

  return (
    <DetailsSection
      id="plans"
      title="Plans"
      intro={
        consultationPlans.length + mentorshipPlans.length > 1
          ? "Pick another plan in the booking panel, and its details show up here."
          : undefined
      }
    >
      <div className="relative rounded-[26px] border-2 border-page-deep bg-page-soft px-4 pb-6 pt-7 md:px-7 md:pb-7">
        <span className="absolute -top-[0.9375rem] z-10 left-4 inline-flex items-center gap-1 rounded-full bg-page-deep px-3 py-1 text-sm font-bold leading-tight text-white md:left-7">
          <Check aria-hidden="true" className="h-4 w-4" />
          Selected
        </span>
        <div
          key={plan.id}
          className="space-y-6 duration-300 animate-in fade-in motion-reduce:animate-none"
        >
          {plan.imageUrl && (
            <div className="relative -mx-4 -mt-7 aspect-[16/7] overflow-hidden rounded-t-[24px] bg-page-line md:-mx-7">
              <Image
                src={plan.imageUrl}
                alt=""
                fill
                sizes="(min-width: 1024px) 50vw, 100vw"
                className="object-cover"
              />
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
            <div className="min-w-0 flex-1 basis-48">
              <h3 className={`${SUBTITLE} break-words`}>{plan.title}</h3>
              <p className="text-zinc-600">{line}</p>
            </div>
            <b className="whitespace-nowrap font-headline text-2xl font-extrabold">
              {formatBuyerPrice(plan.pricePaise)}
            </b>
          </div>
          {plan.subtitle && (
            <p className="break-words text-fluid-lg">{plan.subtitle}</p>
          )}
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
            {facts.map((fact) => (
              <div key={fact.label} className="min-w-0">
                <dt className="text-sm text-zinc-600">{fact.label}</dt>
                <dd className="break-words font-bold">{fact.value}</dd>
              </div>
            ))}
          </dl>
          {description && (
            <p className="line-clamp-4 max-w-[34em] break-words">
              {description}
            </p>
          )}
          <BulletBlock
            heading="Who it’s for"
            mark="arrow"
            items={filled(plan.targetAudience)}
            detailHref={detailHref}
          />
          <BulletBlock
            heading="What you’ll get out of it"
            mark="tick"
            items={filled(plan.learningOutcomes)}
            detailHref={detailHref}
          />
          <BulletBlock
            heading="What’s included"
            mark="tick"
            items={filled(plan.whatsIncluded)}
            detailHref={detailHref}
          />
          <RoadmapPreview contents={contents} detailHref={detailHref} />
          <Link href={detailHref} className={PRIMARY}>
            View full details
          </Link>
        </div>
      </div>
      <ul className="mt-5 flex flex-wrap gap-x-6 gap-y-1 text-base">
        {promises.map((promise) => (
          <li key={promise}>
            <span aria-hidden="true" className="font-bold text-page-deep">
              ✓{" "}
            </span>
            {promise}
          </li>
        ))}
      </ul>
    </DetailsSection>
  );
}
