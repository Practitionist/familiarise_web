"use client";

import { memo } from "react";
import { BadgeCheck, Star } from "lucide-react";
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

function jobLine(job: {
  title: string;
  company: string;
  isCurrent: boolean;
}): string {
  const line = `${job.title}, ${job.company}`;
  return job.isCurrent ? line : `Formerly ${line}`;
}

function sessionLength(hours: number): string {
  const minutes = Math.round(hours * 60);
  if (minutes < 60 || minutes % 60 !== 0) return `${minutes} min`;
  return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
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

  return (
    <Link
      href={`/explore/experts/${expert.id}`}
      className={cn(
        "flex w-[260px] flex-shrink-0 flex-col rounded-[18px] bg-page-soft p-5 text-foreground transition-shadow hover:shadow-lg focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep",
        className,
      )}
    >
      <div className="mb-4 flex items-start justify-between gap-2">
        <Avatar className="h-20 w-20">
          {expert.user.image && (
            <AvatarImage
              src={expert.user.image}
              alt=""
              className="object-cover"
            />
          )}
          <AvatarFallback className="bg-page-deep text-2xl font-bold text-white">
            {initials(expert.user.name || "Expert")}
          </AvatarFallback>
        </Avatar>
        {badge && (
          <span className="shrink-0 whitespace-nowrap rounded-full bg-background px-2.5 py-1 text-[0.6875rem] font-semibold">
            {badge === "trending" ? "Recently reviewed" : "New"}
          </span>
        )}
      </div>

      <h3 className="flex items-center gap-1.5 text-lg font-bold">
        <span className="line-clamp-1">{expert.user.name}</span>
        {expert.isVerified && (
          <BadgeCheck
            aria-label="Verified by Familiarise"
            className="h-5 w-5 flex-shrink-0 text-page-deep"
          />
        )}
      </h3>
      {role && <p className="line-clamp-2 text-sm">{role}</p>}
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

      {session ? (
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
      )}
    </Link>
  );
}

const ExpertMiniCard = memo(ExpertMiniCardImpl);
export default ExpertMiniCard;
