import Image from "next/image";
import Link from "next/link";
import { BadgeCheck, Star } from "lucide-react";

import { reviewerCountLabel } from "@/lib/reviews-display";
import type { fetchOrgBySlug } from "./org-reader";

type OrgData = NonNullable<Awaited<ReturnType<typeof fetchOrgBySlug>>>;

/** One member expert on an organisation's public page, with their published score once it publishes. */
export function ExpertMiniCard({
  expert,
}: Readonly<{
  expert: NonNullable<OrgData["orgMemberships"][number]["expertProfile"]>;
}>) {
  return (
    <Link
      href={`/explore/experts/${expert.id}`}
      className="flex items-center gap-3 p-4 bg-card rounded-xl border border-border hover:border-border hover:shadow-md transition-all group"
    >
      <div className="relative w-12 h-12 flex-shrink-0">
        <Image
          src={
            expert.user.profileDisplayImage ??
            expert.user.image ??
            "/placeholder-user.jpg"
          }
          alt={expert.user.name}
          fill
          className="rounded-xl object-cover"
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1">
          <p className="font-semibold text-sm text-foreground group-hover:text-muted-foreground truncate">
            {expert.user.name}
          </p>
          {expert.isVerified && (
            <BadgeCheck className="w-4 h-4 text-foreground flex-shrink-0" />
          )}
        </div>
        {expert.headline && (
          <p className="text-xs text-muted-foreground truncate">
            {expert.headline}
          </p>
        )}
        <div className="flex items-center gap-2 mt-0.5">
          {/* Suppressed below the publication threshold — say nothing rather than
              print a number one review could define. */}
          {expert.publishedRating !== null && (
            <div className="flex items-center gap-0.5">
              <Star className="w-3 h-3 text-amber-400 fill-amber-400" />
              <span className="text-xs font-medium text-muted-foreground">
                {expert.publishedRating.toFixed(1)} (
                {reviewerCountLabel(expert.ratedReviewerCount)})
              </span>
            </div>
          )}
          {expert.domain && (
            <span className="text-xs text-muted-foreground/70">
              {expert.domain.name}
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}
