"use client";

import Image from "next/image";
import Link from "next/link";
import { BadgeCheck, Star } from "lucide-react";
import { User } from "@prisma/client";
import type { ExpertDetailData } from "../types";
import { NOT_ENOUGH_RATINGS, reviewerCountLabel } from "@/lib/reviews-display";
import { siteLink, webHref } from "@/schemas/url";
import { TEXT_LINK } from "@/components/explore/details/styles";
import { WRAP } from "@/components/marketing/Section";
import { formatCalendarDay } from "@/utils/calendar-day";
import { cn } from "@/utils/tailwind";

interface ProfileHeaderProps {
  userDetails: Pick<
    User,
    "name" | "image" | "profileDisplayImage" | "timezone" | "linkedinUrl"
  >;
  expertDetails: ExpertDetailData;
  reviewCount: number;
}

const OFFERING_LABEL: Record<string, string> = {
  ONE_ON_ONE: "One-to-one calls",
  GROUP: "Group events",
  ASYNC_REVIEW: "Document and code review",
};

const initials = (name: string | null) =>
  (name ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => Array.from(word)[0].toUpperCase())
    .join("");

const joined = (values: (string | null | undefined)[], separator = ", ") =>
  values.filter(Boolean).join(separator);

/** The label and value rows beside the headline; only what the profile holds. */
function factsOf(
  expert: ExpertDetailData,
  timezone: string | null,
): { label: string; value: string }[] {
  const years = expert.experience;
  const place = joined([expert.user?.city, expert.user?.country]);
  return [
    {
      label: "Field",
      value: joined(
        [
          expert.domain?.name,
          years
            ? `${years} ${years === 1 ? "year’s" : "years’"} experience`
            : "",
        ],
        " · ",
      ),
    },
    {
      label: "Specialties",
      value: joined((expert.subDomains ?? []).map((s) => s.name)),
    },
    {
      label: "Tags",
      value: joined(
        (expert.tags ?? []).slice(0, 4).map((tag) => tag.name),
        " · ",
      ),
    },
    { label: "Based in", value: joined([place, timezone], " · ") },
    { label: "Speaks", value: joined(expert.languages ?? []) },
    {
      label: "Offers",
      value: joined(
        (expert.offeringFormats ?? []).map((f) => OFFERING_LABEL[f]),
      ),
    },
    {
      label: "Member since",
      value: expert.createdAt
        ? formatCalendarDay(expert.createdAt, "en-IN", {
            month: "long",
            year: "numeric",
          })
        : "",
    },
  ].filter((fact) => fact.value);
}

/** The profile's opening: cover, portrait, name, headline, score, links and facts. */
export function ProfileHeader({
  userDetails,
  expertDetails,
  reviewCount,
}: ProfileHeaderProps) {
  const score = expertDetails.publishedRating;
  const cover = expertDetails.coverImagePath;
  const photo = userDetails.profileDisplayImage || userDetails.image;
  const headline = expertDetails.headline?.trim();
  const job = expertDetails.user?.workExperiences?.find((w) => w.isCurrent);
  const facts = factsOf(expertDetails, userDetails.timezone);
  // A stored value that is not a web link, or not on the site its label names, is not offered.
  const links = [
    { label: "LinkedIn", href: siteLink("linkedin", userDetails.linkedinUrl) },
    { label: "Twitter", href: siteLink("x", expertDetails.twitterUrl) },
    { label: "GitHub", href: siteLink("github", expertDetails.githubUrl) },
    { label: "Website", href: webHref(expertDetails.websiteUrl) },
  ].flatMap(({ label, href }) => (href ? [{ label, href }] : []));

  return (
    <header className={cn(WRAP, "pt-3")}>
      <Link
        href="/explore/experts"
        className={cn(TEXT_LINK, "text-[0.9375rem]")}
      >
        ← Back to Experts
      </Link>
      <div className="relative mt-1.5 h-36 w-full overflow-hidden rounded-[28px] bg-page-deep md:h-[clamp(150px,16vw,380px)]">
        {cover ? (
          <Image
            src={cover}
            alt=""
            fill
            priority
            sizes="100vw"
            className="object-cover"
          />
        ) : (
          <>
            <span className="absolute inset-0 bg-[repeating-linear-gradient(115deg,transparent_0_26px,#ffffff14_26px_28px)]" />
            <span className="absolute -right-[4%] -top-[10%] aspect-square w-[44%] rounded-full bg-page-line" />
          </>
        )}
      </div>
      <div
        className={cn(
          "grid gap-x-[clamp(1.5rem,3vw,4rem)] md:grid-cols-3 md:grid-rows-[auto_auto_1fr] xl:grid-rows-[auto_1fr]",
        )}
      >
        <div
          className={cn(
            "relative isolate flex h-[330px] items-end overflow-hidden rounded-[28px] border-8 border-white bg-page-deep md:row-span-2 md:h-[clamp(360px,36vw,820px)] md:self-start",
            "mx-3 -mt-[60px] md:mx-0 md:-mt-[70px]",
          )}
        >
          {photo ? (
            <Image
              src={photo}
              alt={userDetails.name || "Expert"}
              fill
              priority
              sizes="(min-width: 768px) 33vw, 100vw"
              className="object-cover"
            />
          ) : (
            <span
              role="img"
              aria-label={userDetails.name || "Expert"}
              className="pl-4 font-headline text-[clamp(9rem,17vw,26rem)] font-extrabold leading-[0.74] tracking-[-0.08em] text-page-line"
            >
              {initials(userDetails.name)}
            </span>
          )}
        </div>
        <div className="min-w-0 pt-5 md:col-span-2 md:pt-6">
          <div className="break-words font-headline text-[clamp(3.25rem,17vw,6rem)] font-extrabold leading-[0.92] tracking-[-0.045em] md:text-[clamp(3.5rem,8vw,13rem)]">
            <h1 className="inline">{userDetails.name}</h1>
            {expertDetails.isVerified && (
              <span
                role="img"
                aria-label="Verified"
                className="ml-[0.6em] inline-block align-middle text-[0.3em] text-page-deep"
              >
                <BadgeCheck aria-hidden="true" className="h-[1em] w-[1em]" />
              </span>
            )}
          </div>
          {job && (
            <p className="mt-3.5 break-words text-[clamp(1.3125rem,1.6vw,2.125rem)] font-semibold leading-snug">
              {job.title} at {job.company}
            </p>
          )}
        </div>
        <div className="min-w-0 md:col-span-2 xl:col-span-1">
          {headline && (
            <blockquote className="my-5 max-w-[18em] break-words font-headline text-[clamp(1.75rem,2.8vw,4rem)] font-extrabold leading-[1.12] tracking-[-0.03em] text-page-deep">
              <span aria-hidden="true">“</span>
              <span>{headline}</span>
              <span aria-hidden="true">”</span>
            </blockquote>
          )}
          {/* The score is NULL until enough distinct reviewers count. */}
          <p className="mt-3 flex flex-wrap items-center gap-x-2">
            {score === null ? (
              <span className="text-zinc-600">{NOT_ENOUGH_RATINGS}</span>
            ) : (
              <>
                <Star
                  aria-hidden="true"
                  className="h-[1.1em] w-[1.1em] fill-amber-500 text-amber-500"
                />
                <b>{score.toFixed(1)}</b>
                <a href="#reviews" className={TEXT_LINK}>
                  from {reviewerCountLabel(expertDetails.ratedReviewerCount)} ·{" "}
                  {reviewCount} {reviewCount === 1 ? "review" : "reviews"}
                </a>
              </>
            )}
          </p>
          {links.length > 0 && (
            <div className="flex flex-wrap gap-x-6">
              {links.map((link) => (
                <a
                  key={link.label}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={TEXT_LINK}
                >
                  {link.label}
                </a>
              ))}
            </div>
          )}
        </div>
        {facts.length > 0 && (
          <dl className="mt-4 min-w-0 self-start text-[0.9375rem] md:col-span-3 xl:col-span-1 xl:col-start-3 xl:row-start-2 xl:mt-5">
            {facts.map((fact) => (
              <div
                key={fact.label}
                className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 border-t-[1.5px] border-page-line py-2.5 md:grid-cols-[8rem_minmax(0,1fr)]"
              >
                <dt className="text-zinc-600">{fact.label}</dt>
                <dd className="break-words font-semibold">{fact.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </header>
  );
}
