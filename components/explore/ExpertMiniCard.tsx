"use client";

import { memo } from "react";
import { BadgeCheck, Star } from "lucide-react";
import Image from "next/image";
import Link from "next/link";

import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { reviewerCountLabel } from "@/lib/reviews-display";
import type { IExpertCardData } from "@/types/expert";
import { cn } from "@/utils/tailwind";

interface ExpertMiniCardProps {
  expert: IExpertCardData;
  badge?: "trending" | "new";
  className?: string;
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const last = words.length > 1 ? words.at(-1) : "";
  return `${words[0]?.[0] ?? ""}${last?.[0] ?? ""}`.toUpperCase();
}

export function jobLine(job: {
  title: string;
  company: string;
  isCurrent: boolean;
}): string {
  const line = `${job.title}, ${job.company}`;
  return job.isCurrent ? line : `Formerly ${line}`;
}

export function sessionLength(hours: number): string {
  const minutes = Math.round(hours * 60);
  if (minutes < 60 || minutes % 60 !== 0) return `${minutes} min`;
  return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
}

/** The photo, or the person's initials when there is none. Size it with `className`. */
export function ExpertFace({
  name,
  image,
  className,
}: Readonly<{
  name: string | null;
  image: string | null;
  className?: string;
}>) {
  return (
    <Avatar className={cn("h-20 w-20 shrink-0", className)}>
      {image && <AvatarImage src={image} alt="" className="object-cover" />}
      <AvatarFallback className="bg-page-deep font-bold text-white">
        {initials(name || "Expert")}
      </AvatarFallback>
    </Avatar>
  );
}

function ExpertMiniCardImpl({
  expert,
  badge,
  className,
}: Readonly<ExpertMiniCardProps>) {
  // Rows arrive with the current job first.
  const job = expert.user.workExperiences?.[0];
  const role = job ? jobLine(job) : expert.domain?.name;
  const session = expert.consultationPlans?.[0];
  const plan = expert.mentorshipPlans?.[0];

  const name = (
    <h3 className="flex items-center gap-1.5 text-lg font-bold">
      <span className="line-clamp-1">{expert.user.name}</span>
      {expert.isVerified && (
        <BadgeCheck
          aria-label="Verified by Familiarise"
          className="h-5 w-5 flex-shrink-0 text-page-deep"
        />
      )}
    </h3>
  );
  const chip = badge && (
    <span
      className={cn(
        "shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold text-page-deep",
        badge === "trending" ? "bg-page-soft" : "bg-white",
      )}
    >
      {badge === "trending" ? "Recently reviewed" : "New"}
    </span>
  );
  const details = (
    <>
      {role && <p className="mt-1.5 line-clamp-2 text-sm">{role}</p>}
      {expert.rating !== null && (
        <p className="mt-1.5 flex items-center gap-1 text-sm">
          <Star aria-hidden className="h-4 w-4 fill-current" />
          <span className="font-semibold">{expert.rating.toFixed(1)}</span>
          {expert.reviewCount !== undefined && (
            <span>· {reviewerCountLabel(expert.reviewCount)}</span>
          )}
        </p>
      )}
      {expert.headline && (
        <p className="mt-3 line-clamp-3 text-[0.9375rem]">{expert.headline}</p>
      )}
    </>
  );
  const price = session ? (
    <p className="mt-auto pt-4 text-sm">
      <span className="whitespace-nowrap text-xl font-bold">
        <BuyerPrice paise={session.pricePaise} />
      </span>{" "}
      <span className="whitespace-nowrap">
        for {sessionLength(session.durationInHours)}
      </span>
    </p>
  ) : (
    plan && (
      <p className="mt-auto pt-4 text-sm">
        Mentorship from{" "}
        <span className="whitespace-nowrap font-bold">
          <BuyerPrice paise={plan.pricePaise} />
        </span>
      </p>
    )
  );
  const view = badge && (
    <span className="mt-3 inline-flex min-h-11 items-center text-[0.9375rem] font-bold underline underline-offset-[5px]">
      View profile
    </span>
  );

  return (
    <Link
      href={`/explore/experts/${expert.id}`}
      className={cn(
        "flex w-[260px] flex-shrink-0 flex-col rounded-[20px] text-zinc-950 transition-shadow hover:shadow-lg focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep",
        badge === "trending"
          ? "border border-page-line bg-white p-5"
          : "bg-page-soft",
        !badge && "p-5",
        badge === "new" && "overflow-hidden",
        className,
      )}
    >
      {badge === "new" ? (
        <>
          <div className="relative flex h-40 items-end bg-page-deep p-4 text-white">
            {expert.user.image ? (
              <Image
                src={expert.user.image}
                alt=""
                fill
                sizes="(min-width: 1024px) 20vw, 80vw"
                className="object-cover"
              />
            ) : (
              <span
                aria-hidden="true"
                className="font-headline text-7xl font-extrabold leading-[0.8] tracking-[-0.06em]"
              >
                {initials(expert.user.name || "Expert")}
              </span>
            )}
            <span className="absolute right-4 top-4">{chip}</span>
          </div>
          <div className="flex flex-1 flex-col p-4">
            {name}
            {details}
            {price}
            {view}
          </div>
        </>
      ) : (
        <>
          {badge ? (
            <div className="flex items-center gap-3">
              <ExpertFace
                name={expert.user.name}
                image={expert.user.image}
                className="h-14 w-14"
              />
              <div className="min-w-0">
                {chip}
                <div className="mt-1">{name}</div>
              </div>
            </div>
          ) : (
            <>
              <ExpertFace
                name={expert.user.name}
                image={expert.user.image}
                className="mb-4 text-2xl"
              />
              {name}
            </>
          )}
          {details}
          {price}
          {view}
        </>
      )}
    </Link>
  );
}

const ExpertMiniCard = memo(ExpertMiniCardImpl);
export default ExpertMiniCard;
