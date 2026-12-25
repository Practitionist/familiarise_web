"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Check } from "lucide-react";
import type { PlanLevel } from "@prisma/client";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { Fold, RuledList } from "@/components/explore/details/lists";
import {
  OUTLINE,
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
import { cn } from "@/utils/tailwind";

interface PlanBase {
  id: string;
  title: string;
  subtitle?: string | null;
  description?: string | null;
  pricePaise: number;
  language?: string | null;
  level?: PlanLevel | null;
  learningOutcomes?: readonly string[] | null;
  whatsIncluded?: readonly string[] | null;
  targetAudience?: readonly string[] | null;
}

export interface ConsultationRowPlan extends PlanBase {
  durationInHours: number;
}

interface RoadmapItem {
  id: string;
  title: string;
  description?: string | null;
  order: number;
  hoursAllotted?: number | null;
}

export interface MentorshipRowPlan extends PlanBase {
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

export interface PlanRowsProps {
  consultationPlans: readonly ConsultationRowPlan[];
  mentorshipPlans: readonly MentorshipRowPlan[];
  /** The plan the booking panel shows. */
  chosenPlanId: string;
  onChoose: (tab: ServiceTab, planId: string) => void;
}

interface Row {
  tab: ServiceTab;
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

function consultationRow(plan: ConsultationRowPlan): Row {
  return {
    tab: "consultation",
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

function mentorshipRow(
  plan: MentorshipRowPlan,
  formatPrice: (paise: number) => string,
): Row {
  const trial = [
    plan.trialPricePaise ? formatPrice(plan.trialPricePaise) : "Free",
    plan.trialDurationMinutes && `${plan.trialDurationMinutes} min`,
  ];
  return {
    tab: "mentorship",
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
  detailHref,
}: Readonly<{
  heading: string;
  items: readonly string[];
  detailHref: string;
}>) {
  if (items.length === 0) return null;
  return (
    <div>
      <h4 className="mb-2 font-bold">{heading}</h4>
      <RuledList items={items.slice(0, PREVIEW_COUNT)} />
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

function PlanRow({
  row,
  chosen,
  onChoose,
}: Readonly<{ row: Row; chosen: boolean; onChoose: () => void }>) {
  const { formatBuyerPrice } = useBuyerPrice();
  const { plan, detailHref } = row;
  const description = plan.description?.trim();
  // The chosen plan opens. Choosing another never closes one, which would move the page under the reader.
  const [open, setOpen] = useState(chosen);
  useEffect(() => {
    if (chosen) setOpen(true);
  }, [chosen]);

  return (
    <details
      open={open}
      onToggle={(event) => {
        // A fold inside the row reports here too.
        if (event.target === event.currentTarget) {
          setOpen(event.currentTarget.open);
        }
      }}
      // Every row has the chosen one's border and padding, so choosing moves nothing.
      className={cn(
        "group/plan relative rounded-[22px] border-2 px-4 transition-colors duration-300 motion-reduce:transition-none md:px-6",
        chosen ? "border-page-deep bg-page-soft" : "border-transparent",
      )}
    >
      <summary className="flex min-h-[5rem] cursor-pointer list-none items-center gap-x-5 py-4 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-page-deep [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-5 gap-y-1">
          <span className="min-w-0 flex-1 basis-48">
            <h3 className={cn(SUBTITLE, "break-words")}>{plan.title}</h3>
            {chosen && (
              <span className="absolute -top-[0.9375rem] left-4 inline-flex items-center gap-1 rounded-full bg-page-deep px-3 py-1 text-sm font-bold leading-tight text-white md:left-6">
                <Check aria-hidden="true" className="h-4 w-4" />
                Chosen
              </span>
            )}
            <span className="block text-zinc-600">{row.line}</span>
          </span>
          <b className="whitespace-nowrap font-headline text-2xl font-extrabold">
            {formatBuyerPrice(plan.pricePaise)}
          </b>
        </span>
        <span aria-hidden="true" className="flex-none text-2xl leading-none">
          <span className="group-open/plan:hidden">+</span>
          <span className="hidden group-open/plan:inline">−</span>
        </span>
      </summary>
      <div className="space-y-6 pb-8 pt-1">
        {plan.subtitle && (
          <p className="break-words text-fluid-lg">{plan.subtitle}</p>
        )}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
          {row.facts.map((fact) => (
            <div key={fact.label} className="min-w-0">
              <dt className="text-sm text-zinc-600">{fact.label}</dt>
              <dd className="break-words font-bold">{fact.value}</dd>
            </div>
          ))}
        </dl>
        {description && (
          <p className="line-clamp-4 max-w-[34em] break-words">{description}</p>
        )}
        <BulletBlock
          heading="Who it’s for"
          items={filled(plan.targetAudience)}
          detailHref={detailHref}
        />
        <BulletBlock
          heading="What you’ll get out of it"
          items={filled(plan.learningOutcomes)}
          detailHref={detailHref}
        />
        <BulletBlock
          heading="What’s included"
          items={filled(plan.whatsIncluded)}
          detailHref={detailHref}
        />
        <RoadmapPreview contents={row.contents} detailHref={detailHref} />
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <button
            type="button"
            aria-pressed={chosen}
            onClick={() => {
              if (!chosen) onChoose();
            }}
            className={cn(chosen ? OUTLINE : PRIMARY, "min-w-[9rem]")}
          >
            {chosen ? "Chosen" : "Choose"}
            <span className="sr-only"> {plan.title}</span>
          </button>
          <Link href={detailHref} className={TEXT_LINK}>
            View full details
          </Link>
        </div>
      </div>
    </details>
  );
}

/**
 * Every one-to-one plan as a row that opens to its details, read from the
 * plan's own fields only. Choosing one puts it in the booking panel and leaves
 * the page where it is. Nothing when the expert sells no one-to-one plan.
 */
export function PlanRows({
  consultationPlans,
  mentorshipPlans,
  chosenPlanId,
  onChoose,
}: Readonly<PlanRowsProps>) {
  const { formatBuyerPriceLabel } = useBuyerPrice();
  const rows = [
    ...consultationPlans.map(consultationRow),
    ...mentorshipPlans.map((plan) =>
      mentorshipRow(plan, formatBuyerPriceLabel),
    ),
  ];
  if (rows.length === 0) return null;
  const promises = [
    "Profile and documents reviewed",
    "Secure payment",
    ...(consultationPlans.length > 0
      ? ["Money back if your expert cancels a call"]
      : []),
    ...(mentorshipPlans.length > 0
      ? ["Unscheduled mentorship sessions refunded in full"]
      : []),
  ];

  return (
    <DetailsSection
      id="plans"
      title="Plans"
      intro={
        rows.length > 1
          ? "Open a plan to see what’s in it, then choose the one you want to book."
          : undefined
      }
    >
      <div className="divide-y-[1.5px] divide-page-line">
        {rows.map((row) => (
          <div key={row.plan.id} className="py-3.5 first:pt-2">
            <PlanRow
              row={row}
              chosen={row.plan.id === chosenPlanId}
              onChoose={() => onChoose(row.tab, row.plan.id)}
            />
          </div>
        ))}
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
