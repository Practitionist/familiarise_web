"use client";

import { useState, useEffect, useMemo } from "react";
import { UTC_ZONE } from "@/lib/time/viewer-zone";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PlanDetailBody } from "../../../components/PlanDetailBody";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { Badge } from "@/components/ui/badge";
import Image from "next/image";
import Link from "next/link";
import { motion } from "framer-motion";
import { Calendar, Clock, Users, GraduationCap, ArrowLeft } from "lucide-react";
import { batchSeatsLabel, deriveBatchCards } from "@/lib/booking/batch-cards";
import {
  CoHostList,
  hasPublicExpertPage,
} from "@/app/explore/programs/plans/components/CoHostList";
import { BatchSchedule } from "./BatchSchedule";
import { ClientClassRegistration } from "./ClientClassRegistration";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { generateProgramImageUrl } from "@/lib/explore/programs";
import { FeatureItem } from "@/app/explore/programs/plans/components/FeatureItem";
import { PlanScoreLine } from "@/app/explore/programs/plans/components/PlanScoreLine";
import type { TClassPlanDetailsData } from "../types";

interface ClassDetailsProps {
  readonly plan: TClassPlanDetailsData;
  /** Batches' appointments the signed-in viewer holds a seat on; read by the server. */
  readonly enrolledAppointmentIds: readonly string[];
  /** Batches' appointments the viewer is on the notify-me list of; read by the server. */
  readonly waitingAppointmentIds: readonly string[];
  /** Who the server rendered for, so the client can refresh on a mismatch. */
  readonly viewerUserId: string | null;
  /** The signed-in viewer's saved zone, read by the server; null when anonymous or unset. */
  readonly profileZone: string | null;
  /** The plan's reviews, streamed by the server under the schedule. */
  readonly reviews?: React.ReactNode;
}

export function ClassDetails({
  plan,
  enrolledAppointmentIds,
  waitingAppointmentIds,
  viewerUserId,
  profileZone,
  reviews,
}: ClassDetailsProps) {
  const [browserZone, setBrowserZone] = useState<string | null>(null);
  useEffect(() => {
    setBrowserZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  }, []);
  const viewer = useViewerZone(browserZone);
  // One zone for every time on the page: the server-read profile zone renders the
  // same on both sides; without one, UTC until the browser's zone is known.
  const zone = profileZone ?? (browserZone ? viewer.zone : UTC_ZONE);
  const cards = useMemo(
    () => deriveBatchCards(plan, plan.classes, new Date(), { timeZone: zone }),
    [plan, zone],
  );

  return (
    <main className="min-h-screen bg-muted">
      {/* Hero Banner */}
      <div className="relative h-[350px] md:h-[400px] w-full overflow-hidden">
        <Image
          src={generateProgramImageUrl(plan.imageUrl)}
          alt="Class cover"
          fill
          className="object-cover"
          priority
        />
        <div className="absolute inset-0 bg-gradient-to-t from-zinc-950 via-zinc-950/60 to-transparent" />

        {/* Title Overlay */}
        <div className="absolute bottom-0 left-0 right-0 z-10">
          <div className="max-w-[1600px] mx-auto px-4 md:px-8 lg:px-12 pb-8">
            <Badge className="bg-background text-foreground mb-4">Class</Badge>
            <h1 className="text-fluid-4xl tracking-tight font-bold text-white mb-2">
              {plan.title}
            </h1>
            <div className="flex items-center gap-4 text-white/80">
              <span className="text-2xl md:text-3xl font-bold text-white">
                <BuyerPrice
                  paise={plan.pricePaise}
                  noteClassName="text-white/70"
                />
              </span>
              <span className="text-white/60">•</span>
              <span>{plan.durationInMonths} months</span>
            </div>
            <PlanScoreLine
              publishedRating={plan.publishedRating}
              ratedReviewerCount={plan.ratedReviewerCount}
            />
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="w-full max-w-[92%] xl:max-w-[88%] 2xl:max-w-[1600px] mx-auto py-8 md:py-12">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8 lg:gap-12">
          {/* Sidebar */}
          <motion.div
            className="contents lg:col-start-3 lg:row-start-1 lg:block"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.1 }}
          >
            <div className="contents lg:sticky lg:top-24 lg:block lg:space-y-6">
              {/* Date, price and the one action, before anything else. */}
              <div className="order-1">
                <ClientClassRegistration
                  plan={plan}
                  maxParticipants={plan.maxParticipants ?? undefined}
                  enrolledAppointmentIds={enrolledAppointmentIds}
                  waitingAppointmentIds={waitingAppointmentIds}
                  viewerUserId={viewerUserId}
                  waitlistEnabled={plan.waitlistEnabled}
                  batch={cards.find((c) => c.canEnrol) ?? cards[0]}
                  zone={zone}
                />
              </div>
              <div className="order-3 space-y-6">
                {/* Instructor Card */}
                <Card className="border-border shadow-sm">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-lg">Your Instructor</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="flex items-center gap-4 mb-4">
                      <div className="relative h-16 w-16 rounded-full overflow-hidden ring-2 ring-border">
                        <Image
                          src={
                            plan.expertProfile?.user?.image ??
                            "/placeholder-user.jpg"
                          }
                          alt={plan.expertProfile?.user?.name ?? "Instructor"}
                          fill
                          className="object-cover"
                        />
                      </div>
                      <div className="min-w-0">
                        <h3 className="font-semibold text-foreground">
                          {plan.expertProfile?.user?.name}
                        </h3>
                        <p className="text-sm text-muted-foreground">
                          Expert Instructor
                        </p>
                      </div>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      An experienced professional dedicated to sharing knowledge
                      and expertise.
                    </p>
                    {hasPublicExpertPage(plan.expertProfile) && (
                      <Link
                        href={`/explore/experts/${plan.expertProfile?.id}`}
                        className="inline-flex items-center gap-1 text-sm font-medium text-foreground hover:text-muted-foreground mt-3"
                      >
                        View Full Profile
                        <ArrowLeft className="w-4 h-4 rotate-180" />
                      </Link>
                    )}
                  </CardContent>
                </Card>

                <CoHostList
                  collaborators={plan.collaborators}
                  className="border-border shadow-sm"
                />
              </div>
            </div>
          </motion.div>

          {/* Main Content */}
          <motion.div
            className="order-2 space-y-8 lg:col-span-2 lg:col-start-1 lg:row-start-1"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
          >
            {/* Features Grid */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <FeatureItem
                icon={<Calendar className="h-5 w-5" />}
                label="Duration"
                value={`${plan.durationInMonths} months`}
              />
              <FeatureItem
                icon={<Clock className="h-5 w-5" />}
                label="Weekly"
                value={`${plan.sessionsPerWeek} sessions`}
              />
              <FeatureItem
                icon={<Users className="h-5 w-5" />}
                label="Participants"
                value={batchSeatsLabel(cards, plan.maxParticipants)}
              />
              <FeatureItem
                icon={<GraduationCap className="h-5 w-5" />}
                label="Level"
                value={planLevelLabel(plan.level)}
              />
            </div>

            {/* Everything between the facts grid and the schedule is the
                shared body — see PlanDetailBody for why these four pages
                stopped each owning a copy. */}
            <PlanDetailBody
              aboutHeading="About this class"
              description={plan.description}
              learningOutcomes={plan.learningOutcomes}
              targetAudience={plan.targetAudience}
              whatsIncluded={plan.whatsIncluded}
              curriculum={plan.classContents}
              curriculumHeading="Course content"
              prerequisites={plan.prerequisites}
              materialProvided={plan.materialProvided}
              filesIncluded={plan.materials}
              faqs={plan.faqs}
              topics={plan.topics}
            />

            {/* Schedule */}
            <Card id="dates" className="scroll-mt-24 border-border shadow-sm">
              <CardContent className="p-6 md:p-8">
                <h2 className="text-xl font-semibold text-foreground mb-6">
                  Class Schedule
                </h2>
                <BatchSchedule
                  plan={plan}
                  cards={cards}
                  zone={zone}
                  enrolledAppointmentIds={enrolledAppointmentIds}
                  waitingAppointmentIds={waitingAppointmentIds}
                  viewerUserId={viewerUserId}
                />
              </CardContent>
            </Card>

            {reviews}
          </motion.div>
        </div>
      </div>
    </main>
  );
}
