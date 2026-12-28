"use client";

import { BadgeCheck, Star } from "lucide-react";
import Link from "next/link";

import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { NOT_ENOUGH_RATINGS, reviewerCountLabel } from "@/lib/reviews-display";
import type { IExpertCardData } from "@/types/expert";
import { cn } from "@/utils/tailwind";

import { FOCUS_LIGHT } from "./ui";

const FIELD_COLOURS: Record<string, string> = {
  technology: "bg-[#1b45b4]",
  business: "bg-[#14264f]",
  "creative arts": "bg-[#6a1030]",
  health: "bg-[#0f6b52]",
  "personal development": "bg-[#2b0a2e]",
};

function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  return words
    .slice(0, 2)
    .map((word) => word.charAt(0))
    .join("")
    .toUpperCase();
}

function Price({ expert }: Readonly<{ expert: IExpertCardData }>) {
  const session = expert.consultationPlans?.[0];
  const plan = expert.mentorshipPlans?.[0];
  if (session) {
    return (
      <>
        <b className="whitespace-nowrap text-xl">
          <BuyerPrice paise={session.pricePaise} />
        </b>{" "}
        for {Math.round(session.durationInHours * 60)} min
      </>
    );
  }
  if (!plan) return null;
  return (
    <>
      Mentorship from{" "}
      <b className="whitespace-nowrap text-xl">
        <BuyerPrice paise={plan.pricePaise} />
      </b>
    </>
  );
}

export function ExpertCard({
  expert,
  className,
}: Readonly<{ expert: IExpertCardData; className?: string }>) {
  const field = expert.domain?.name;
  // Rows arrive with the current job first.
  const job = expert.user.workExperiences?.[0];
  const role = job?.title ?? expert.headline;
  return (
    <Link
      href={`/explore/experts/${expert.id}`}
      className={cn(
        FOCUS_LIGHT,
        "flex flex-col overflow-hidden rounded-[22px] border border-[#303036] bg-[#151518] text-white transition-transform motion-safe:hover:-translate-y-1.5",
        className,
      )}
    >
      <span
        className={cn(
          "relative block h-[150px] md:h-[clamp(150px,11vw,270px)]",
          FIELD_COLOURS[field?.toLowerCase() ?? ""] ?? "bg-[#1c1a17]",
        )}
      >
        <Avatar className="h-full w-full rounded-none">
          {expert.user.image && (
            <AvatarImage
              src={expert.user.image}
              alt=""
              className="aspect-auto"
            />
          )}
          <AvatarFallback
            aria-hidden="true"
            className="items-end justify-start rounded-none bg-transparent px-[18px] pb-2.5 font-headline text-[clamp(4.75rem,5.4vw,8.25rem)] font-extrabold leading-[0.9] tracking-[-0.05em]"
          >
            {initials(expert.user.name || "Expert")}
          </AvatarFallback>
        </Avatar>
        {field && (
          <span className="absolute left-3 top-3 rounded-full bg-black/45 px-2.5 py-1 text-[0.8125rem] font-semibold">
            {field}
          </span>
        )}
      </span>
      <div className="flex flex-1 flex-col gap-1.5 p-[18px]">
        <div className="flex items-center gap-1.5">
          <h3 className="truncate text-lg font-bold">{expert.user.name}</h3>
          {expert.isVerified && (
            <BadgeCheck
              aria-label="Verified by Familiarise"
              className="h-[18px] w-[18px] flex-none text-[#8fb3ff]"
            />
          )}
        </div>
        {role && (
          <span className="line-clamp-1 text-sm text-[#a9a9b2]">{role}</span>
        )}
        {job?.company && (
          <span className="truncate text-[0.9375rem] font-semibold">
            {job.isCurrent ? job.company : `Formerly ${job.company}`}
          </span>
        )}
        <span className="flex items-center gap-1 text-sm">
          {expert.rating === null ? (
            <span className="text-[#a9a9b2]">{NOT_ENOUGH_RATINGS}</span>
          ) : (
            <>
              <Star aria-hidden="true" className="h-4 w-4 fill-current" />
              <b>{expert.rating.toFixed(1)}</b>
              <span className="text-[#a9a9b2]">
                {reviewerCountLabel(expert.reviewCount ?? 0)}
              </span>
            </>
          )}
        </span>
        <span className="mt-auto border-t border-[#2c2c31] pt-2.5 text-sm">
          <Price expert={expert} />
        </span>
      </div>
    </Link>
  );
}
