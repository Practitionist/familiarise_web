"use client";

import Link from "next/link";
import Image from "next/image";
import { motion } from "framer-motion";
import {
  CalendarDays,
  Clock,
  GraduationCap,
  Globe,
  Repeat,
  Sparkles,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { PlanDetailBody } from "../../../components/PlanDetailBody";
import { FeatureItem } from "../../../components/FeatureItem";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { planTotalHours } from "@/lib/booking/entitlement";
import {
  BuyerPrice,
  useBuyerPrice,
} from "@/components/pricing/BuyerPriceProvider";
import type { getSubscriptionPlanDetail } from "@/lib/data/plan-details";
import { expertPlanHref, trialBookingHref } from "@/lib/explore/plan-selection";
import type { TrialOffer } from "@/lib/trials/plan-offer";

type SubscriptionPlanDetail = NonNullable<
  Awaited<ReturnType<typeof getSubscriptionPlanDetail>>
>;

/** Books this plan's trial on the expert's page, or says why there is none to book. */
function TrialAction({
  plan,
  offer,
  mentorName,
}: Readonly<{
  plan: SubscriptionPlanDetail;
  offer: TrialOffer;
  mentorName: string;
}>) {
  const { formatBuyerPriceLabel } = useBuyerPrice();
  if (offer !== "open") {
    return (
      <p className="text-xs text-muted-foreground text-center">
        {offer === "held"
          ? `You have already booked or had a trial with ${mentorName}.`
          : `${mentorName} isn't taking new trials right now.`}
      </p>
    );
  }
  const minutes = plan.trialDurationMinutes;
  const paid = plan.trialPricePaise > 0;
  return (
    <div className="space-y-2">
      <Button asChild variant="outline" className="w-full h-11">
        <Link href={trialBookingHref(plan.expertProfileId, plan.id)}>
          {paid
            ? `Book a ${minutes}-minute trial for ${formatBuyerPriceLabel(plan.trialPricePaise)}`
            : `Book a free ${minutes}-minute trial`}
        </Link>
      </Button>
      <p className="text-xs text-muted-foreground text-center">
        Pick from {mentorName}&apos;s open times. It doesn&apos;t start the
        mentorship.
      </p>
    </div>
  );
}

export function SubscriptionDetails({
  plan,
  fullyBooked,
  trialOffer,
}: Readonly<{
  plan: SubscriptionPlanDetail;
  fullyBooked: boolean;
  /** Null when the plan offers this viewer no trial. */
  trialOffer: TrialOffer | null;
}>) {
  const consultant = plan.expertProfile;
  const mentorName = consultant?.user?.name ?? "This expert";

  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-8">
          <Badge className="bg-muted text-muted-foreground mb-3">
            Mentorship programme
          </Badge>
          <h1 className="text-3xl md:text-4xl font-bold text-foreground tracking-tight">
            {plan.title}
          </h1>
          {plan.subtitle && (
            <p className="text-lg text-muted-foreground mt-2 max-w-3xl">
              {plan.subtitle}
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 pb-16">
          <motion.div
            className="lg:col-span-2 space-y-8"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
          >
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <FeatureItem
                icon={<CalendarDays className="h-5 w-5" />}
                label="Duration"
                value={`${plan.durationInMonths} month${plan.durationInMonths !== 1 ? "s" : ""}`}
              />
              <FeatureItem
                icon={<Repeat className="h-5 w-5" />}
                label="Cadence"
                value={`${plan.sessionsPerWeek}/week`}
              />
              <FeatureItem
                icon={<Clock className="h-5 w-5" />}
                label="Sessions"
                value={`${plan.totalSessions} total`}
              />
              <FeatureItem
                icon={<GraduationCap className="h-5 w-5" />}
                label="Level"
                value={planLevelLabel(plan.level)}
              />
            </div>

            <PlanDetailBody
              aboutHeading="About this programme"
              description={plan.description}
              learningOutcomes={plan.learningOutcomes}
              targetAudience={plan.targetAudience}
              whatsIncluded={plan.whatsIncluded}
              curriculum={plan.mentorshipContents}
              curriculumHeading="Your roadmap"
              prerequisites={plan.prerequisites}
              materialProvided={plan.materialProvided}
              filesIncluded={plan.materials}
              faqs={plan.faqs}
              topics={plan.topics}
            />
          </motion.div>

          {/* Sidebar: price + booking */}
          <motion.div
            className="lg:col-span-1"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.1 }}
          >
            <Card className="border-border shadow-sm lg:sticky lg:top-24">
              <CardContent className="p-6 space-y-5">
                <div>
                  <p className="text-3xl font-bold text-foreground">
                    <BuyerPrice paise={plan.pricePaise} />
                  </p>
                  <p className="text-sm text-muted-foreground mt-1">
                    for {plan.durationInMonths} month
                    {plan.durationInMonths !== 1 ? "s" : ""} ·{" "}
                    {planTotalHours(plan)}h total
                  </p>
                </div>

                <div className="flex flex-wrap gap-2">
                  <Badge variant="secondary" className="gap-1.5">
                    <Globe className="w-3 h-3" />
                    {plan.language}
                  </Badge>
                  {trialOffer === "open" && !fullyBooked && (
                    <Badge
                      variant="secondary"
                      className="gap-1.5 bg-emerald-50 text-emerald-700"
                    >
                      <Sparkles className="w-3 h-3" />
                      Trial available
                    </Badge>
                  )}
                </div>

                {fullyBooked ? (
                  <div className="space-y-2">
                    <Button disabled className="w-full h-11">
                      Fully booked
                    </Button>
                    <p className="text-xs text-muted-foreground text-center">
                      {mentorName} isn&apos;t taking new mentorship clients
                      right now.
                    </p>
                  </div>
                ) : (
                  <Button asChild className="w-full h-11">
                    <Link href={`/checkout/plans/subscription/${plan.id}`}>
                      Start mentorship
                    </Link>
                  </Button>
                )}
                {trialOffer && !fullyBooked && (
                  <TrialAction
                    plan={plan}
                    offer={trialOffer}
                    mentorName={mentorName}
                  />
                )}

                {consultant && (
                  <div className="pt-5 border-t border-border">
                    <p className="text-xs uppercase tracking-wide text-muted-foreground mb-3">
                      Your mentor
                    </p>
                    <Link
                      href={expertPlanHref(
                        consultant.id,
                        "mentorship",
                        plan.id,
                      )}
                      className="flex items-center gap-3 group"
                    >
                      <div className="relative w-11 h-11 flex-shrink-0">
                        <Image
                          src={
                            consultant.user?.image ?? "/placeholder-user.jpg"
                          }
                          alt={mentorName}
                          fill
                          className="rounded-xl object-cover"
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="font-medium text-sm text-foreground group-hover:underline truncate">
                          {mentorName}
                        </p>
                        {consultant.headline && (
                          <p className="text-xs text-muted-foreground truncate">
                            {consultant.headline}
                          </p>
                        )}
                      </div>
                    </Link>
                  </div>
                )}
              </CardContent>
            </Card>
          </motion.div>
        </div>
      </div>
    </div>
  );
}
