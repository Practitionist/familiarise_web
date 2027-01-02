"use client";

import Link from "next/link";
import { useState } from "react";
import { BadgeCheck } from "lucide-react";

import { ExpertFace } from "@/components/explore/ExpertMiniCard";
import { jobLine, sessionLength } from "@/lib/explore/person-lines";
import { useToast } from "@/hooks/use-toast";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { CompanyLogo } from "@/components/ui/company-logo";
import {
  BuyerPrice,
  useBuyerPrice,
} from "@/components/pricing/BuyerPriceProvider";
import { planDurationText } from "@/lib/offerings/plan-length-copy";
import type { IExpertCardData } from "@/types/expert";
import { reviewerCountLabel } from "@/lib/reviews-display";
import { cn } from "@/utils/tailwind";

import { SHEET_THEME } from "./sheet-theme";
import { FOCUS, TEXT_BUTTON } from "./theme";

interface ExpertDetailsSheetProps {
  expert: IExpertCardData | null;
  onClose: () => void;
}

/**
 * Right-side details drawer for the explore-experts listing.
 *
 * Adapts the Book Appointment prototype (list stays on the page, details fade
 * in from the side) onto the canonical `Sheet side="right"` primitive: Radix
 * drives slide-in-from-right + overlay fade, no vaul/framer-motion needed.
 * Content reuses the card's public fields (profile + plans + reviews summary)
 * with a sticky footer for View Profile / Trial / Book deep-links.
 */
export default function ExpertDetailsSheet({
  expert,
  onClose,
}: Readonly<ExpertDetailsSheetProps>) {
  const { formatBuyerPriceLabel } = useBuyerPrice();
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const profileHref = expert ? `/explore/experts/${expert.id}` : "#";

  // Copies the absolute profile URL — the drawer is a quick-view, so Share
  // (pass this expert along) earns its slot; Book session only duplicated
  // the card CTA and the profile page.
  const shareProfile = () => {
    if (!expert) return;
    const url = `${window.location.origin}${profileHref}`;
    navigator.clipboard.writeText(url).then(
      () => {
        setCopied(true);
        toast({ title: "Profile link copied!" });
        setTimeout(() => setCopied(false), 2000);
      },
      () => {
        toast({
          title: "Couldn't copy the link",
          description:
            "Copy it from the address bar after opening the profile.",
        });
      },
    );
  };
  const plans = expert?.mentorshipPlans ?? [];
  const cheapest =
    plans.length > 0
      ? [...plans].sort((a, b) => a.pricePaise - b.pricePaise)[0]
      : null;
  // Cheapest 1:1 session — one headline line so the drawer answers "what does
  // a single session cost" where the Book button lives. Full 1:1 catalog
  // stays on the profile page.
  const oneOnOne = expert?.consultationPlans ?? [];
  const cheapestOneOnOne =
    oneOnOne.length > 0
      ? [...oneOnOne].sort((a, b) => a.pricePaise - b.pricePaise)[0]
      : null;
  // Cheapest trial across plans (mirrors ExpertCard's trialOffer) — first
  // in array order is not the headline offer when plans are unsorted.
  const trialPlan =
    [...plans]
      .filter((p) => p.trialEnabled)
      .sort((a, b) => a.trialPricePaise - b.trialPricePaise)[0] ?? null;
  const experiences = expert?.user.workExperiences ?? [];
  // Recent-review sample (card query takes up to 10 ratings, no text) — an
  // average + distribution, honestly labelled as a sample.
  const sampledRatings = expert?.reviews?.map((r) => r.rating) ?? [];
  const reviewAvg =
    sampledRatings.length > 0
      ? sampledRatings.reduce((s, r) => s + r, 0) / sampledRatings.length
      : null;
  const reviewDist = [5, 4, 3, 2, 1].map(
    (star) => sampledRatings.filter((r) => Math.round(r) === star).length,
  );

  const heading = "mb-2 mt-6 text-[1.0625rem] font-bold";
  const pill = "rounded-full bg-page-soft px-3 py-1 text-sm font-semibold";
  const action = cn(
    "inline-flex min-h-12 w-full items-center justify-center rounded-xl border-2 border-page-deep px-4 font-bold text-page-deep hover:bg-page-soft",
    FOCUS,
  );
  const job = experiences[0];

  return (
    <Sheet open={!!expert} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        hideClose
        style={SHEET_THEME.style}
        className={cn(
          SHEET_THEME.className,
          "flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-[540px]",
        )}
      >
        {expert && (
          <>
            <SheetHeader className="border-b border-zinc-200 p-6 pb-4 text-left">
              <div className="flex items-center justify-between">
                <p className="text-sm font-bold">Quick view</p>
                <SheetClose className={TEXT_BUTTON}>Close</SheetClose>
              </div>
              <div className="flex items-center gap-4">
                <ExpertFace
                  name={expert.user.name}
                  image={expert.user.image}
                  className="text-2xl"
                />
                <div className="min-w-0">
                  <SheetTitle className="flex items-center gap-1.5 font-headline text-[2rem] font-extrabold leading-tight tracking-[-0.035em]">
                    <span className="min-w-0 break-words">
                      {expert.user.name}
                    </span>
                    {expert.isVerified && (
                      <BadgeCheck
                        className="h-5 w-5 shrink-0 text-page-deep"
                        aria-label="Verified by Familiarise"
                      />
                    )}
                  </SheetTitle>
                  <SheetDescription
                    className={cn("text-base text-zinc-700", !job && "sr-only")}
                  >
                    {job ? jobLine(job) : "Expert profile summary"}
                  </SheetDescription>
                  {expert.organizationBadge && (
                    <Link
                      href={`/explore/enterprise/organisations/${expert.organizationBadge.slug}`}
                      className={cn(
                        "inline-flex min-h-11 items-center text-sm underline underline-offset-4",
                        FOCUS,
                      )}
                    >
                      With {expert.organizationBadge.name}
                    </Link>
                  )}
                </div>
              </div>
            </SheetHeader>

            <div className="min-h-0 flex-1 overflow-y-auto p-6 pt-4">
              {expert.headline && (
                <p className="mb-4 font-headline text-[1.375rem] leading-snug">
                  “{expert.headline}”
                </p>
              )}
              <p className="text-[0.9375rem]">
                {[
                  expert.experience
                    ? `${expert.experience} years’ experience`
                    : null,
                  expert.languages?.length
                    ? `Speaks ${expert.languages.join(", ")}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              <p className="text-[0.9375rem] text-zinc-600">
                Member since {new Date(expert.createdAt).getFullYear()}
              </p>

              {experiences.length > 0 && (
                <>
                  <h3 className={heading}>Work history</h3>
                  <ul>
                    {experiences.map((exp, i) => (
                      <li
                        key={`${expert.id}-drawer-company-${i}`}
                        className="flex items-center gap-3 border-t border-page-line py-2.5"
                      >
                        <CompanyLogo
                          companyName={exp.company}
                          companyDomain={exp.companyDomain ?? undefined}
                          size={32}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block font-semibold">
                            {exp.company}
                          </span>
                          <span className="block text-sm text-zinc-600">
                            {exp.title}
                          </span>
                        </span>
                        {exp.isCurrent && <span className={pill}>Current</span>}
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {(expert.domain?.name || expert.subDomains.length > 0) && (
                <>
                  <h3 className={heading}>Field</h3>
                  <p>
                    {[
                      expert.domain?.name,
                      expert.subDomains
                        .slice(0, 4)
                        .map((sd) => sd.name)
                        .join(", "),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </>
              )}

              {expert.tags.length > 0 && (
                <>
                  <h3 className={heading}>Skills</h3>
                  <ul className="flex flex-wrap gap-1.5">
                    {expert.tags.slice(0, 8).map((t) => (
                      <li key={t.id} className={pill}>
                        {t.name}
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {reviewAvg !== null && (
                <>
                  <h3 className={heading}>Recent reviews</h3>
                  <p>
                    <b className="font-headline text-4xl">
                      {reviewAvg.toFixed(1)}
                    </b>{" "}
                    <span className="text-zinc-600">
                      {sampledRatings.length}-review sample
                    </span>
                  </p>
                  {expert.rating !== null && (
                    <p className="text-sm text-zinc-600">
                      Overall {expert.rating.toFixed(1)} from{" "}
                      {reviewerCountLabel(expert.reviewCount ?? 0)}
                    </p>
                  )}
                  <ul className="mt-2 space-y-1.5">
                    {reviewDist.map((count, i) => (
                      <li
                        key={5 - i}
                        className="grid grid-cols-[3.5rem_minmax(0,1fr)_2rem] items-center gap-2.5 text-sm"
                      >
                        <span>{5 - i} star</span>
                        <span className="block h-2 overflow-hidden rounded-full bg-page-soft">
                          <span
                            className="block h-full bg-page-deep"
                            style={{
                              width: `${(count / sampledRatings.length) * 100}%`,
                            }}
                          />
                        </span>
                        <span className="tabular-nums">{count}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}

              {expert.description && (
                <>
                  <h3 className={heading}>About</h3>
                  <p className="leading-relaxed">{expert.description}</p>
                </>
              )}

              {(cheapestOneOnOne || cheapest || trialPlan) && (
                <>
                  <h3 className={heading}>Prices</h3>
                  {cheapestOneOnOne && (
                    <p>
                      <b className="whitespace-nowrap">
                        <BuyerPrice paise={cheapestOneOnOne.pricePaise} />
                      </b>{" "}
                      for a {sessionLength(cheapestOneOnOne.durationInHours)}{" "}
                      1:1 call
                    </p>
                  )}
                  {cheapest && (
                    <p>
                      Mentorship from{" "}
                      <b className="whitespace-nowrap">
                        <BuyerPrice paise={cheapest.pricePaise} />
                      </b>{" "}
                      for {planDurationText(cheapest)}
                    </p>
                  )}
                  {trialPlan && (
                    <p className="text-zinc-600">
                      {trialPlan.trialPricePaise > 0
                        ? `Trial available · ${formatBuyerPriceLabel(trialPlan.trialPricePaise)}`
                        : "Free intro call available"}
                    </p>
                  )}
                </>
              )}

              <div className="mt-6 grid gap-2">
                <Link
                  href={profileHref}
                  className={cn(
                    action,
                    "bg-page-deep text-white hover:bg-page-deep hover:opacity-90",
                  )}
                >
                  View full profile
                </Link>
                {trialPlan && (
                  <Link href={`${profileHref}?action=trial`} className={action}>
                    {trialPlan.trialPricePaise > 0
                      ? `Trial · ${formatBuyerPriceLabel(trialPlan.trialPricePaise)}`
                      : "Free intro call"}
                  </Link>
                )}
                <button
                  type="button"
                  onClick={shareProfile}
                  className={cn(TEXT_BUTTON, "justify-center")}
                >
                  {copied ? "Copied!" : "Share profile"}
                </button>
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
