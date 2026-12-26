"use client";

import { memo, useId, useState } from "react";
import Link from "next/link";
import { BadgeCheck, Star } from "lucide-react";

import { ExpertFace } from "@/components/explore/ExpertMiniCard";
import { jobLine, sessionLength } from "@/lib/explore/person-lines";
import { WRAP } from "@/components/marketing/Section";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { CompanyLogo } from "@/components/ui/company-logo";
import { rowLayout } from "@/lib/explore/shelves";
import { reviewerCountLabel } from "@/lib/reviews-display";
import type { IExpertCardData } from "@/types/expert";
import { cn } from "@/utils/tailwind";

interface FeaturedExpertsProps {
  experts: IExpertCardData[];
  onQuickView?: (expert: IExpertCardData) => void;
}

const FOCUS_DARK =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-white";
const LINK = `inline-flex min-h-11 items-center text-[0.9375rem] font-bold underline underline-offset-[5px] ${FOCUS_DARK}`;
const SILVER =
  "bg-gradient-to-br from-zinc-400 via-white to-zinc-400 bg-clip-text text-transparent";

/** How the cards after the first are laid out, by how many there are. */
const REST_COLUMNS: Record<number, string> = {
  2: "md:grid-cols-2",
  3: "md:grid-cols-3",
  4: "md:grid-cols-2 [@media(min-width:2200px)]:grid-cols-4",
};

function Name({
  expert,
  className,
}: Readonly<{ expert: IExpertCardData; className: string }>) {
  return (
    <h3 className={cn("flex items-center gap-1.5 font-bold", className)}>
      <span className="min-w-0">{expert.user.name}</span>
      {expert.isVerified && (
        <BadgeCheck
          aria-label="Verified by Familiarise"
          className="h-5 w-5 shrink-0"
        />
      )}
    </h3>
  );
}

function role(expert: IExpertCardData) {
  const job = expert.user.workExperiences?.[0];
  return job ? jobLine(job) : expert.domain?.name;
}

function Facts({ expert }: Readonly<{ expert: IExpertCardData }>) {
  return (
    <p className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-sm">
      {expert.rating !== null && (
        <span className="inline-flex items-center gap-1 whitespace-nowrap">
          <Star aria-hidden className="h-4 w-4 fill-current" />
          <b>{expert.rating.toFixed(1)}</b>
          {expert.reviewCount !== undefined && (
            <span className="text-zinc-400">
              {reviewerCountLabel(expert.reviewCount)}
            </span>
          )}
        </span>
      )}
      {expert.experience !== null && expert.experience > 0 && (
        <span className="text-zinc-400">{expert.experience} years</span>
      )}
      {expert.domain?.name && (
        <span className="text-zinc-400">{expert.domain.name}</span>
      )}
    </p>
  );
}

/** Headline, description, companies, languages and skills. */
function Story({
  expert,
  large,
}: Readonly<{ expert: IExpertCardData; large?: boolean }>) {
  const companies = expert.user.workExperiences?.slice(0, 2) ?? [];
  const languages = expert.languages?.slice(0, 3) ?? [];
  const skills = expert.tags.slice(0, 2);
  return (
    <>
      {expert.headline && (
        <p
          className={cn(
            "line-clamp-3 font-headline leading-snug",
            large ? "text-[clamp(1.375rem,1.7vw,2.125rem)]" : "text-lg",
          )}
        >
          “{expert.headline}”
        </p>
      )}
      {expert.description && (
        <p className="line-clamp-2 text-sm text-zinc-400">
          {expert.description}
        </p>
      )}
      {companies.length > 0 && (
        <ul className="flex flex-wrap gap-x-4 gap-y-2">
          {companies.map((job, i) => (
            <li
              key={`${job.company}-${i}`}
              className="flex items-center gap-2 text-sm font-semibold"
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
      {languages.length > 0 && (
        <p className="text-sm text-zinc-400">Speaks {languages.join(", ")}</p>
      )}
      {skills.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {skills.map((tag) => (
            <li
              key={tag.id}
              className="rounded-full bg-zinc-800 px-3 py-1 text-sm font-semibold"
            >
              {tag.name}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Price({ expert }: Readonly<{ expert: IExpertCardData }>) {
  const session = expert.consultationPlans?.[0];
  if (!session) return <span />;
  return (
    <p className="text-sm text-zinc-400">
      <b className="whitespace-nowrap font-headline text-[1.75rem] text-white">
        <BuyerPrice paise={session.pricePaise} />
      </b>{" "}
      <span className="whitespace-nowrap">
        1:1, {sessionLength(session.durationInHours)}
      </span>
    </p>
  );
}

function RankCard({
  expert,
  rank,
}: Readonly<{ expert: IExpertCardData; rank: number }>) {
  const [open, setOpen] = useState(false);
  const storyId = useId();
  const firstName = expert.user.name?.split(" ")[0];
  return (
    <li className="flex flex-col gap-2.5 rounded-[20px] border border-zinc-800 bg-zinc-950 p-5">
      <div className="flex items-center gap-3.5">
        <ExpertFace
          name={expert.user.name}
          image={expert.user.image}
          className="h-14 w-14"
        />
        <div className="min-w-0">
          <Name expert={expert} className="text-lg md:text-xl" />
          {role(expert) && (
            <p className="line-clamp-2 text-sm text-zinc-400">{role(expert)}</p>
          )}
        </div>
        <span
          className={cn(
            "ml-auto font-headline text-5xl font-extrabold leading-none md:text-6xl",
            SILVER,
          )}
        >
          {rank}
        </span>
      </div>
      <Facts expert={expert} />
      <button
        type="button"
        aria-expanded={open}
        aria-controls={storyId}
        onClick={() => setOpen((was) => !was)}
        className={cn(LINK, "self-start md:hidden")}
      >
        {open ? "Less" : "More"} about {firstName}
      </button>
      <div
        id={storyId}
        className={cn("flex-col gap-2.5 md:flex", open ? "flex" : "hidden")}
      >
        <Story expert={expert} />
      </div>
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1">
        <Price expert={expert} />
        <Link
          href={`/explore/experts/${expert.id}`}
          aria-label={`View profile of ${expert.user.name}`}
          className={LINK}
        >
          View profile
        </Link>
      </div>
    </li>
  );
}

function FeaturedExpertsImpl({
  experts,
  onQuickView,
}: Readonly<FeaturedExpertsProps>) {
  const rated = experts.filter((expert) => expert.rating !== null).slice(0, 5);
  if (rowLayout(rated.length) === "none") return null;
  const [first, ...rest] = rated;
  const plan = first.mentorshipPlans?.[0];

  return (
    <section
      aria-labelledby="highest-rated"
      className="relative isolate bg-black py-9 text-white md:py-12"
    >
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-[radial-gradient(#ffffff2e_1px,transparent_1.5px)] bg-[length:24px_24px] [mask-image:radial-gradient(ellipse_75%_65%_at_50%_35%,#000_30%,transparent_80%)]"
      />
      <div className={WRAP}>
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <h2
            id="highest-rated"
            className={cn(
              "pb-1 font-headline text-[clamp(2.125rem,4.4vw,6rem)] font-extrabold leading-none tracking-[-0.045em]",
              SILVER,
            )}
          >
            Highest rated
          </h2>
          <p className="text-zinc-400">Ordered by rating, not by payment.</p>
        </div>
        <div className="mt-6 grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.7fr)] xl:gap-6">
          <div className="flex flex-col gap-3.5 rounded-3xl border border-zinc-700 bg-zinc-900 p-5 md:p-[clamp(1.25rem,2vw,2.5rem)]">
            <div className="flex items-start justify-between gap-4">
              <ExpertFace
                name={first.user.name}
                image={first.user.image}
                className="h-24 w-24 text-3xl md:h-32 md:w-32 md:text-5xl"
              />
              <span
                className={cn(
                  "font-headline text-[clamp(4.75rem,7vw,9.5rem)] font-extrabold leading-[0.8]",
                  SILVER,
                )}
              >
                1
              </span>
            </div>
            <p className="self-start rounded-full bg-zinc-800 px-3 py-1 text-sm font-semibold">
              Top rated
            </p>
            <Name
              expert={first}
              className="font-headline text-[clamp(2.125rem,2.8vw,3.75rem)] font-extrabold leading-tight tracking-[-0.035em]"
            />
            {role(first) && <p className="text-zinc-400">{role(first)}</p>}
            <Facts expert={first} />
            <Story expert={first} large />
            <div className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
              <div>
                <Price expert={first} />
                {plan && (
                  <p className="text-sm text-zinc-400">
                    Mentorship from{" "}
                    <span className="whitespace-nowrap">
                      <BuyerPrice paise={plan.pricePaise} />
                    </span>
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <Link
                  href={`/explore/experts/${first.id}`}
                  aria-label={`View profile of ${first.user.name}`}
                  className={cn(
                    "inline-flex min-h-12 items-center rounded-xl bg-white px-5 font-bold text-zinc-950",
                    FOCUS_DARK,
                  )}
                >
                  View profile
                </Link>
                {onQuickView && (
                  <button
                    type="button"
                    onClick={() => onQuickView(first)}
                    aria-label={`Quick view of ${first.user.name}`}
                    className={LINK}
                  >
                    Quick view
                  </button>
                )}
              </div>
            </div>
          </div>
          <ol start={2} className={cn("grid gap-4", REST_COLUMNS[rest.length])}>
            {rest.map((expert, i) => (
              <RankCard key={expert.id} expert={expert} rank={i + 2} />
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

export const FeaturedExperts = memo(FeaturedExpertsImpl);
