"use client";

import { memo, useId, useState, type MouseEvent } from "react";
import Link from "next/link";
import { BadgeCheck, Star } from "lucide-react";
import type { PlanEmailSupport } from "@prisma/client";

import { ExpertFace } from "@/components/explore/ExpertMiniCard";
import { jobLine, sessionLength } from "@/lib/explore/person-lines";
import {
  BuyerPrice,
  useBuyerPrice,
} from "@/components/pricing/BuyerPriceProvider";
import { CompanyLogo } from "@/components/ui/company-logo";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PLAN_EMAIL_SUPPORT_TEXT } from "@/lib/labels/plan-labels";
import { planDurationText } from "@/lib/offerings/plan-length-copy";
import { reviewerCountLabel } from "@/lib/reviews-display";
import type { IExpertCardData } from "@/types/expert";
import { cn } from "@/utils/tailwind";

import { FOCUS, TEXT_BUTTON } from "./theme";

interface ExpertCardProps {
  expert: IExpertCardData;
  /** Place in the list: the first row starts unfolded. */
  index: number;
  /** Opens the quick-view drawer instead of navigating. */
  onSelect?: (expert: IExpertCardData) => void;
}

interface MentorshipPlanData {
  pricePaise: number;
  durationInMonths: number;
  durationInWeeks?: number | null;
  sessionsPerWeek: number | null;
  emailSupport: PlanEmailSupport | null;
  totalSessions: number | null;
}

/** False for blanks and the placeholders people leave behind ("none", "n/a", …). */
const isMeaningfulText = (
  value: string | null | undefined,
): value is string => {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return !/^(none|n\/?a|na|null|nil|tbd|-+|\.+)$/i.test(trimmed);
};

const durationText = (
  plan: Pick<MentorshipPlanData, "durationInMonths" | "durationInWeeks">,
) =>
  plan.durationInMonths === 12 && !plan.durationInWeeks
    ? "1 year"
    : planDurationText(plan);

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const LABEL = "mr-2 text-[0.8125rem] font-bold text-zinc-600";

function PlanFacts({ plan }: Readonly<{ plan: MentorshipPlanData }>) {
  return (
    <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
      <b className="whitespace-nowrap font-headline text-[1.375rem]">
        <BuyerPrice paise={plan.pricePaise} />
      </b>
      {plan.sessionsPerWeek !== null && plan.sessionsPerWeek > 0 && (
        <span>{count(plan.sessionsPerWeek, "session")} a week</span>
      )}
      {plan.totalSessions !== null && plan.totalSessions > 0 && (
        <span>{count(plan.totalSessions, "session")} in all</span>
      )}
      {plan.emailSupport && (
        <span>{PLAN_EMAIL_SUPPORT_TEXT[plan.emailSupport]}</span>
      )}
    </p>
  );
}

function MentorshipTabs({
  expertId,
  plans,
}: Readonly<{
  expertId: string;
  plans: NonNullable<IExpertCardData["mentorshipPlans"]>;
}>) {
  // Plans of the same length are numbered apart.
  const labels = plans.map((plan, index) => {
    const base = durationText(plan);
    const same = plans.filter((other) => durationText(other) === base);
    if (same.length === 1) return base;
    const nth = plans
      .slice(0, index + 1)
      .filter((other) => durationText(other) === base);
    return `${base} (${nth.length})`;
  });

  return (
    <Tabs defaultValue={plans[0].id}>
      <p className={LABEL}>Mentorship</p>
      <TabsList className="mt-1 flex h-auto flex-wrap justify-start gap-1.5 bg-transparent p-0">
        {plans.map((plan, index) => (
          <TabsTrigger
            key={`${expertId}-tab-${plan.id}`}
            value={plan.id}
            className="min-h-11 rounded-full border border-page-deep px-3.5 text-sm font-semibold text-zinc-950 data-[state=active]:bg-page-deep data-[state=active]:text-white"
          >
            {labels[index]}
          </TabsTrigger>
        ))}
      </TabsList>
      {plans.map((plan) => (
        <TabsContent key={`${expertId}-plan-${plan.id}`} value={plan.id}>
          <PlanFacts plan={plan} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

export const ExpertCard = memo(function ExpertCard({
  expert,
  index,
  onSelect,
}: Readonly<ExpertCardProps>) {
  const { formatBuyerPriceLabel } = useBuyerPrice();
  const [open, setOpen] = useState(index === 0);
  const profileHref = `/explore/experts/${expert.id}`;
  const nameId = useId();
  const aboutId = useId();
  const extraId = useId();

  const plans = [...(expert.mentorshipPlans ?? [])].sort(
    (a, b) => a.durationInMonths - b.durationInMonths,
  );
  // The cheapest trial across the plans is the honest headline price.
  const trialPrices = plans
    .filter((plan) => plan.trialEnabled)
    .map((plan) => plan.trialPricePaise ?? 0);
  const trialPrice = trialPrices.length > 0 ? Math.min(...trialPrices) : null;
  // The card data is ordered by price, so the first 1:1 plan is the cheapest.
  const session = expert.consultationPlans?.[0];
  const jobs = expert.user.workExperiences?.slice(0, 3) ?? [];
  const role = jobs[0] ? jobLine(jobs[0]) : null;
  const about = isMeaningfulText(expert.description)
    ? expert.description.trim()
    : null;
  const experience = expert.experience || null;
  const languages = expert.languages ?? [];
  const firstName = expert.user.name?.split(" ")[0];
  const hasExtra = experience !== null || jobs.length > 0 || plans.length > 0;

  // A click on the row opens the quick view, except on anything that has its own
  // action. No role="button": it would flatten those for assistive tech, and the
  // Quick view button serves keyboard users.
  const openFromRow = (event: MouseEvent) => {
    const own = "a,button,[role=tablist],[role=tabpanel]";
    if (event.target instanceof Element && !event.target.closest(own)) {
      onSelect?.(expert);
    }
  };

  return (
    <article
      aria-labelledby={nameId}
      {...(onSelect ? { onClick: openFromRow } : {})}
      className={cn(
        "grid animate-slide-up gap-x-7 gap-y-3 border-b border-page-line py-6 motion-reduce:animate-none lg:grid-cols-[minmax(0,1fr)_11.875rem] xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)_11.875rem] xl:grid-rows-[auto_1fr] [@media(min-width:1700px)]:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.1fr)_13.75rem] [@media(min-width:1700px)]:grid-rows-[auto] [@media(min-width:1700px)]:gap-x-9",
        onSelect && "cursor-pointer",
      )}
    >
      <div className="grid grid-cols-[4rem_minmax(0,1fr)] content-start gap-x-4 gap-y-2 lg:grid-cols-[5rem_minmax(0,1fr)] xl:row-span-2 [@media(min-width:1700px)]:row-span-1">
        <ExpertFace
          name={expert.user.name}
          image={expert.user.image}
          className="h-16 w-16 text-2xl lg:row-span-2 lg:h-20 lg:w-20 lg:text-3xl"
        />
        <div className="min-w-0">
          <h3 className="flex items-center gap-1.5 font-headline text-[1.5625rem] font-extrabold leading-tight tracking-[-0.03em] md:text-[1.875rem]">
            <span id={nameId} className="min-w-0 break-words">
              {expert.user.name}
            </span>
            {expert.isVerified && (
              <BadgeCheck
                aria-label="Verified by Familiarise"
                className="h-5 w-5 shrink-0 text-page-deep"
              />
            )}
          </h3>
          {role && <p>{role}</p>}
          {expert.organizationBadge && (
            <Link
              href={`/explore/enterprise/organisations/${expert.organizationBadge.slug}`}
              className={cn(
                "inline-flex min-h-11 items-center text-sm text-zinc-600 underline underline-offset-4",
                FOCUS,
              )}
            >
              With {expert.organizationBadge.name}
            </Link>
          )}
        </div>
        <div className="col-span-2 min-w-0 lg:col-span-1 lg:col-start-2">
          {isMeaningfulText(expert.headline) && (
            <p className="mb-1.5 max-w-[28em] font-headline text-[1.3125rem] leading-snug">
              “{expert.headline.trim()}”
            </p>
          )}
          {expert.rating !== null && (
            <p className="flex items-center gap-1 text-sm">
              <Star aria-hidden className="h-4 w-4 fill-current" />
              <b>{expert.rating.toFixed(1)}</b>
              <span className="text-zinc-600">
                {reviewerCountLabel(expert.reviewCount ?? 0)}
              </span>
            </p>
          )}
          {(about || hasExtra) && (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={`${aboutId} ${extraId}`}
              onClick={() => setOpen((was) => !was)}
              className={cn(
                "flex min-h-11 items-center gap-3 text-[0.9375rem] font-bold",
                !about && "lg:hidden",
                FOCUS,
              )}
            >
              More about {firstName}
              <span aria-hidden="true" className="text-2xl font-medium">
                {open ? "−" : "+"}
              </span>
            </button>
          )}
          <p
            id={aboutId}
            className={cn("text-zinc-600", (!open || !about) && "hidden")}
          >
            {about}
          </p>
        </div>
      </div>

      <div className="min-w-0 space-y-2 text-sm xl:col-start-2 xl:row-start-1">
        {(expert.domain?.name || expert.subDomains.length > 0) && (
          <p>
            <span className={LABEL}>Field</span>
            {[
              expert.domain?.name,
              expert.subDomains
                .slice(0, 2)
                .map((sub) => sub.name)
                .join(", "),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        {expert.tags.length > 0 && (
          <div>
            <span className={LABEL}>Skills</span>
            <ul className="mt-1 flex flex-wrap gap-1.5">
              {expert.tags.slice(0, 3).map((tag) => (
                <li
                  key={tag.id}
                  className="rounded-full bg-page-soft px-2.5 py-0.5 text-[0.8125rem] font-semibold"
                >
                  {tag.name}
                </li>
              ))}
            </ul>
          </div>
        )}
        {languages.length > 0 && (
          <p>
            <span className={LABEL}>Speaks</span>
            {languages.join(", ")}
          </p>
        )}
      </div>

      <div
        id={extraId}
        className={cn(
          "min-w-0 content-start gap-2 lg:grid xl:col-start-2 xl:row-start-2 [@media(min-width:1700px)]:col-start-3 [@media(min-width:1700px)]:row-start-1",
          open ? "grid" : "hidden",
        )}
      >
        {experience !== null && (
          <p className={LABEL}>{experience} years’ experience</p>
        )}
        {jobs.length > 0 && (
          <ul className="flex flex-wrap gap-x-3.5 gap-y-1.5">
            {jobs.map((job, i) => (
              <li
                key={`${job.company}-${i}`}
                className="flex items-center gap-2 text-[0.9375rem] font-semibold"
              >
                <CompanyLogo
                  companyName={job.company}
                  companyDomain={job.companyDomain ?? undefined}
                  size={26}
                />
                {job.company}
              </li>
            ))}
          </ul>
        )}
        {plans.length > 0 && (
          <MentorshipTabs expertId={expert.id} plans={plans} />
        )}
      </div>

      <div className="flex flex-col gap-1.5 lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:text-right xl:col-start-3 xl:row-span-2 [@media(min-width:1700px)]:col-start-4 [@media(min-width:1700px)]:row-span-1">
        {session && (
          <>
            <p className="whitespace-nowrap font-headline text-[2.5rem] font-extrabold leading-none">
              <BuyerPrice paise={session.pricePaise} />
            </p>
            <p className="text-[0.9375rem] text-zinc-600">
              1:1 call, {sessionLength(session.durationInHours)}
            </p>
          </>
        )}
        <Link
          href={profileHref}
          className={cn(
            "inline-flex min-h-12 items-center justify-center rounded-xl border-2 border-page-deep font-bold text-page-deep hover:bg-page-soft",
            FOCUS,
          )}
        >
          View Profile
        </Link>
        <Link
          href={`${profileHref}?action=book`}
          className={cn(
            "inline-flex min-h-12 items-center justify-center rounded-xl bg-page-deep font-bold text-white hover:opacity-90",
            FOCUS,
          )}
        >
          Book session
        </Link>
        <div className="flex flex-wrap gap-x-5 lg:justify-between lg:gap-x-3">
          {trialPrice !== null && (
            <Link href={`${profileHref}?action=trial`} className={TEXT_BUTTON}>
              {trialPrice > 0
                ? `Trial · ${formatBuyerPriceLabel(trialPrice)}`
                : "Free intro call"}
            </Link>
          )}
          {onSelect && (
            <button
              type="button"
              onClick={() => onSelect(expert)}
              aria-label={`Quick view of ${expert.user.name}`}
              className={TEXT_BUTTON}
            >
              Quick view
            </button>
          )}
        </div>
      </div>
    </article>
  );
});
