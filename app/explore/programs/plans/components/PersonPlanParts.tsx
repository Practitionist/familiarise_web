/** The parts the call and mentorship pages share. */
import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";

import { ClosingBand } from "@/components/explore/details/ClosingBand";
import {
  DISPLAY,
  FOCUS_LIGHT,
  SILVER,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import {
  PublicBreadcrumb,
  publicBreadcrumbItems,
} from "@/components/explore/PublicBreadcrumb";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { PLATFORM_DEFAULT_TIERS } from "@/lib/payments/operations/cancellation-policy";
import { reviewerCountLabel } from "@/lib/reviews-display";
import { cn } from "@/utils/tailwind";

interface PlanExpert {
  id: string;
  headline?: string | null;
  experience?: number | null;
  languages?: string[];
  publishedRating?: number | null;
  ratedReviewerCount?: number | null;
  verificationStatus?: string | null;
  user: {
    name: string | null;
    image?: string | null;
    workExperiences?: { company: string; isCurrent: boolean }[];
  };
}

export const PRICE =
  "whitespace-nowrap font-headline text-[clamp(3rem,4.4vw,3.875rem)] font-extrabold leading-none tracking-[-0.045em]";
export const CHIP =
  "rounded-full px-3 py-1 text-sm font-bold leading-snug text-page-deep";

export const firstName = (name: string | null | undefined) =>
  name?.trim().split(/\s+/)[0];

const initials = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0])
    .join("");

/** An organisation's own ladder governs only the bookings it pays for. */
export const ORG_TERMS_NOTE =
  "If your organisation pays for the booking, its own refund terms can apply.";

/** The platform's one-to-one ladder in words, longest notice first. */
export function noticeSteps() {
  return PLATFORM_DEFAULT_TIERS.map((tier, index) => {
    const before = PLATFORM_DEFAULT_TIERS[index - 1]?.hoursBefore;
    let when = `${tier.hoursBefore} hours or more before`;
    if (tier.hoursBefore === 0) when = `Under ${before} hours before`;
    else if (before !== undefined) {
      when = `${tier.hoursBefore} to ${before} hours before`;
    }
    return { pct: tier.refundPct, when };
  });
}

function published(expert: PlanExpert | null | undefined) {
  if (typeof expert?.publishedRating !== "number") return null;
  return {
    score: expert.publishedRating.toFixed(1),
    reviewers: reviewerCountLabel(expert.ratedReviewerCount ?? 0),
  };
}

export function PlanOpening({
  tag,
  title,
  subtitle,
  expert,
  price,
}: Readonly<{
  tag: string;
  title: string;
  subtitle?: string | null;
  expert: PlanExpert | null | undefined;
  /** The price card beside the title on a wide screen; narrower ones have the panel. */
  price: ReactNode;
}>) {
  const rating = published(expert);
  const name = firstName(expert?.user.name);
  return (
    <header className={cn(WRAP, "pt-3")}>
      <div className="grid gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,1fr)_23.75rem] lg:items-end [@media(min-width:2000px)]:grid-cols-[minmax(0,1fr)_27.5rem]">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <div className="min-w-0 max-w-full [&_a]:py-3">
              <PublicBreadcrumb
                items={publicBreadcrumbItems(
                  expert ? { id: expert.id, name: expert.user.name } : null,
                  title,
                )}
              />
            </div>
            <span className={cn(CHIP, "bg-page-soft")}>{tag}</span>
          </div>
          <h1
            className={cn(
              DISPLAY,
              "my-4 max-w-[11em] text-balance break-words",
              title.length > 40
                ? "text-[clamp(2.5rem,5vw,4.75rem)]"
                : "text-[clamp(3.25rem,8.6vw,8rem)]",
              // After the size, which would otherwise drop it.
              "leading-[0.95]",
            )}
          >
            {title}
          </h1>
          {subtitle && (
            <p className="max-w-[28em] break-words text-[clamp(1.25rem,2vw,1.75rem)] leading-snug">
              {subtitle}
            </p>
          )}
          {rating && (
            <p className="mt-3 flex flex-wrap items-center gap-x-2">
              <span aria-hidden="true">★</span>
              <b>{rating.score}</b>
              <a href="#expert" className={TEXT_LINK}>
                {name ? `${name}’s rating` : "Expert rating"}, from{" "}
                {rating.reviewers}
              </a>
            </p>
          )}
        </div>
        <div className="hidden rounded-[26px] bg-page-soft p-6 lg:block">
          {price}
        </div>
      </div>
    </header>
  );
}

export function PanelExpert({
  label,
  expert,
  href,
  trust,
}: Readonly<{
  label: string;
  expert: PlanExpert | null | undefined;
  href: string;
  trust: readonly string[];
}>) {
  const lines = [
    ...(expert?.verificationStatus === "VERIFIED"
      ? ["Profile and documents reviewed"]
      : []),
    ...trust,
  ];
  return (
    <div className="mt-4 border-t-[1.5px] border-page-line pt-3">
      {expert && (
        <>
          <p className="text-sm text-zinc-600">{label}</p>
          <Link href={href} className={TEXT_LINK}>
            {expert.user.name ?? "Your expert"}
          </Link>
          {expert.headline && (
            <p className="break-words text-sm">{expert.headline}</p>
          )}
        </>
      )}
      <ul className="mt-3 space-y-1 text-sm">
        {lines.map((line) => (
          <li key={line} className="flex gap-2">
            <span aria-hidden="true" className="font-bold text-page-deep">
              ✓
            </span>
            {line}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Who the booking is with, on the black that runs into the footer. */
export function ExpertBand({
  title,
  expert,
  href,
}: Readonly<{ title: string; expert: PlanExpert; href: string }>) {
  const name = expert.user.name ?? "Your expert";
  const earlier = [
    ...new Set(
      (expert.user.workExperiences ?? [])
        .filter((job) => !job.isCurrent && job.company)
        .map((job) => job.company),
    ),
  ];
  const facts = [
    expert.experience
      ? `${expert.experience} ${expert.experience === 1 ? "year’s" : "years’"} experience`
      : null,
    expert.languages?.length ? expert.languages.join(", ") : null,
  ].filter(Boolean);
  const rating = published(expert);
  return (
    <ClosingBand id="expert" labelledBy="expert-heading">
      <div className="xl:grid xl:grid-cols-[clamp(13.75rem,15.6vw,21.25rem)_minmax(0,1fr)] xl:items-start xl:gap-x-[clamp(1.75rem,2.4vw,3.25rem)]">
        <h2
          id="expert-heading"
          className={cn(
            SILVER,
            "mb-7 font-headline text-[clamp(2rem,2.1vw,3rem)] font-extrabold leading-[1.04] tracking-[-0.04em] xl:mb-0",
          )}
        >
          {title}
        </h2>
        <div className="grid min-w-0 gap-8 md:grid-cols-[clamp(12.5rem,18vw,21rem)_minmax(0,1fr)] md:gap-x-14">
          <div className="relative isolate flex h-[clamp(15rem,24vw,27.5rem)] items-end overflow-hidden rounded-[28px] bg-page-deep">
            {expert.user.image ? (
              <Image
                src={expert.user.image}
                alt={name}
                fill
                sizes="(min-width: 768px) 21rem, 100vw"
                className="object-cover"
              />
            ) : (
              <span
                aria-hidden="true"
                className={cn(
                  DISPLAY,
                  "pl-3 text-[clamp(7rem,11vw,13rem)] leading-[0.74] tracking-[-0.08em] text-white/85",
                )}
              >
                {initials(name)}
              </span>
            )}
          </div>
          <div className="min-w-0 break-words">
            <h3 className="font-headline text-[clamp(1.75rem,2.4vw,2.75rem)] font-extrabold leading-tight">
              {name}
              {expert.verificationStatus === "VERIFIED" && (
                <span className="ml-3 inline-block rounded-full border border-white/40 px-3 py-0.5 align-middle font-sans text-sm font-bold">
                  Verified
                </span>
              )}
            </h3>
            {expert.headline && (
              <p className="mt-2 text-lg font-semibold">{expert.headline}</p>
            )}
            {facts.length > 0 && <p className="mt-4">{facts.join(" · ")}</p>}
            {earlier.length > 0 && <p>Earlier at {earlier.join(" and ")}.</p>}
            {rating && (
              <p className="mt-3">
                <span aria-hidden="true">★ </span>
                <b>{rating.score}</b> from {rating.reviewers}
              </p>
            )}
            <Link
              href={href}
              className={cn(TEXT_LINK, FOCUS_LIGHT, "mt-2 text-white")}
            >
              View the profile
            </Link>
          </div>
        </div>
      </div>
    </ClosingBand>
  );
}

/** The shape of a call or mentorship page while its plan loads. */
export function PersonPlanSkeleton({
  palette,
}: Readonly<{ palette: "cobalt" | "wine" }>) {
  const bar = "rounded-xl bg-page-soft motion-safe:animate-pulse";
  return (
    <Shell palette={PALETTES[palette]}>
      <div aria-hidden="true" className={cn(WRAP, "space-y-5 py-6")}>
        <div className={cn(bar, "h-6 w-48")} />
        <div className="grid gap-x-14 gap-y-6 lg:grid-cols-[minmax(0,1fr)_23.75rem] lg:items-end">
          <div className="space-y-4">
            <div className={cn(bar, "h-24 max-w-3xl")} />
            <div className={cn(bar, "h-8 max-w-xl")} />
          </div>
          <div className={cn(bar, "h-56 rounded-[26px]")} />
        </div>
        <div className={cn(bar, "h-24")} />
        <div className="h-80 rounded-[30px] bg-black" />
      </div>
    </Shell>
  );
}
