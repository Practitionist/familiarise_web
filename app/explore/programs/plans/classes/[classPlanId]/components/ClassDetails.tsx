"use client";

import { useState, useEffect, useMemo } from "react";
import Image from "next/image";
import { useSearchParams } from "next/navigation";

import { DetailsFrame } from "@/components/explore/details/DetailsFrame";
import { DetailsSection } from "@/components/explore/details/DetailsSection";
import { Facts } from "@/components/explore/details/lists";
import { DISPLAY } from "@/components/explore/details/styles";
import { WRAP } from "@/components/marketing/Section";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { deriveBatchCards, batchSeatsLabel } from "@/lib/booking/batch-cards";
import { WAITLIST_RETURN_PARAM } from "@/lib/booking/interest/waitlist-return";
import { hoursLong } from "@/lib/explore/plan-facts";
import { PROGRAM_COVER_PLACEHOLDER } from "@/lib/explore/programs";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone, UTC_ZONE } from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";

import { CoHostList } from "../../../components/CoHostList";
import { PlanCrumb } from "../../../components/PlanCrumb";
import { PlanScoreLine } from "../../../components/PlanScoreLine";
import {
  menuOf,
  PlanAbout,
  PlanAudience,
  PlanBefore,
  PlanIncluded,
  PlanOutcomes,
  PlanQuestions,
  planSectionsPresent,
} from "../../../components/PlanSections";
import { BatchSchedule } from "./BatchSchedule";
import { ClassRefunds } from "./ClassRefunds";
import { ClientClassRegistration } from "./ClientClassRegistration";
import { CourseContent } from "./CourseContent";
import type { RefusedSeat, UnfinishedSeat } from "@/lib/data/viewer-seats";
import type { TClassPlanDetailsData } from "../types";

interface ClassDetailsProps {
  readonly plan: TClassPlanDetailsData;
  /** Batches' appointments the signed-in viewer holds a seat on; read by the server. */
  readonly enrolledAppointmentIds: readonly string[];
  /** The viewer's seats whose payment is still open; read by the server. */
  readonly unfinishedSeats?: readonly UnfinishedSeat[];
  /** The batches checkout would not sell the viewer again; read by the server. */
  readonly refusedSeats?: readonly RefusedSeat[];
  /** Batches' appointments the viewer is on the notify-me list of; read by the server. */
  readonly waitingAppointmentIds: readonly string[];
  /** Who the server rendered for, so the client can refresh on a mismatch. */
  readonly viewerUserId: string | null;
  /** The signed-in viewer's saved zone, read by the server; null when anonymous or unset. */
  readonly profileZone: string | null;
  /** The plan's reviews, streamed by the server as the page's closing band. */
  readonly reviews?: React.ReactNode;
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function ClassDetails({
  plan,
  enrolledAppointmentIds,
  unfinishedSeats,
  refusedSeats,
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
  const returnedId = useSearchParams()?.get(WAITLIST_RETURN_PARAM);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const batch =
    cards.find((c) => c.classId === pickedId) ??
    cards.find((c) => c.classId === returnedId) ??
    cards.find((c) => c.canEnrol) ??
    cards[0];

  const late =
    batch?.enrolment.state === "open" && batch.enrolment.isLateJoin
      ? batch.enrolment
      : null;
  const heroPaise =
    batch?.enrolment.state === "open"
      ? batch.enrolment.basePaise
      : plan.pricePaise;
  let priceNote = "";
  if (late) priceNote = `for the ${count(late.remaining, "session")} left`;
  else if (plan.totalSessions) {
    priceNote = `all ${count(plan.totalSessions, "session")}`;
  }
  const months = count(plan.durationInMonths, "month");
  const day = (at: Date) => formatInViewerZone(at, zone, "d MMM");
  const lateJoin = (plan.lateJoinUntilSession ?? 1) > 1;

  const facts = [
    {
      label: "Dates",
      value:
        batch?.startsAt && batch.endsAt
          ? `${day(batch.startsAt)} to ${day(batch.endsAt)}`
          : "To be announced",
    },
    { label: "Duration", value: months },
    ...(plan.totalSessions
      ? [{ label: "Sessions", value: `${plan.totalSessions} in all` }]
      : []),
    { label: "Weekly", value: count(plan.sessionsPerWeek, "session") },
    ...(plan.sessionDurationInHours
      ? [
          {
            label: "Each session",
            value: hoursLong(plan.sessionDurationInHours),
          },
        ]
      : []),
    {
      label: "Participants",
      value: batchSeatsLabel(cards, plan.maxParticipants),
    },
    { label: "Level", value: planLevelLabel(plan.level) },
    ...(plan.language ? [{ label: "Language", value: plan.language }] : []),
    { label: "Format", value: "Live online" },
    ...(lateJoin ? [{ label: "Late joining", value: "Allowed" }] : []),
    ...(plan.recordingEnabled
      ? [{ label: "Recording", value: "Up to the host" }]
      : []),
  ];

  const present = planSectionsPresent(plan);
  const menu = menuOf([
    { id: "about", label: "About", present: present.about },
    { id: "learn", label: "What you learn", present: present.learn },
    { id: "dates", label: "Dates", present: true },
    {
      id: "content",
      label: "Course content",
      present: (plan.classContents?.length ?? 0) > 0,
    },
    { id: "included", label: "Included", present: present.included },
    {
      id: "people",
      label: "Teacher and team",
      present: !!plan.expertProfile || (plan.collaborators?.length ?? 0) > 0,
    },
    { id: "refunds", label: "Refunds", present: plan.pricePaise > 0 },
    { id: "questions", label: "Questions", present: present.questions },
    { id: "reviews", label: "Reviews", present: !!reviews },
  ]);

  const cover =
    plan.imageUrl && plan.imageUrl !== PROGRAM_COVER_PLACEHOLDER
      ? plan.imageUrl
      : null;
  const stat = "font-headline font-extrabold leading-tight tracking-[-0.04em]";

  return (
    <Shell palette={PALETTES.navy}>
      <header className="relative isolate bg-page-deep text-white">
        {cover && (
          <>
            <Image
              src={cover}
              alt=""
              fill
              priority
              sizes="100vw"
              className="-z-20 object-cover"
            />
            <div className="absolute inset-0 -z-10 bg-gradient-to-b from-[#0a1230]/85 via-[#0a1230]/60 to-[#0a1230]/95" />
          </>
        )}
        <div className={cn(WRAP, "pb-[clamp(1.75rem,4vw,3.5rem)] pt-3.5")}>
          <PlanCrumb plan={plan} />
          <div className="grid items-end gap-x-14 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
            <div className="min-w-0">
              <h1
                className={cn(
                  DISPLAY,
                  "mt-[clamp(3rem,9vw,12.5rem)] max-w-[11em] text-balance break-words text-[clamp(2.75rem,7.4vw,11.25rem)] leading-none",
                )}
              >
                {plan.title}
              </h1>
              {plan.subtitle && (
                <p className="mt-4 max-w-[36em] text-fluid-lg">
                  {plan.subtitle}
                </p>
              )}
            </div>
            <div className="mt-8 flex flex-wrap justify-between gap-x-8 gap-y-4 border-t-[1.5px] border-white/30 pt-5">
              <p>
                <span className="block">Class</span>
                <b
                  className={cn(
                    stat,
                    "block whitespace-nowrap text-[clamp(2.25rem,3.3vw,5.25rem)] text-page-soft",
                  )}
                >
                  {months}
                </b>
                <span className="block">live, on video</span>
              </p>
              <p>
                <span className="block">Price</span>
                <b
                  className={cn(
                    stat,
                    "block whitespace-nowrap text-[clamp(2.25rem,3.3vw,5.25rem)] text-page-soft",
                  )}
                >
                  <BuyerPrice paise={heroPaise} noteClassName="text-white/70" />
                </b>
                {priceNote && <span className="block">{priceNote}</span>}
              </p>
              <p>
                <span className="block">Rated</span>
                <PlanScoreLine
                  large
                  publishedRating={plan.publishedRating}
                  ratedReviewerCount={plan.ratedReviewerCount}
                />
              </p>
            </div>
          </div>
        </div>
      </header>

      <DetailsFrame
        menu={menu}
        menuLabel="Sections"
        panel={
          <ClientClassRegistration
            plan={plan}
            maxParticipants={plan.maxParticipants ?? undefined}
            enrolledAppointmentIds={enrolledAppointmentIds}
            unfinishedSeats={unfinishedSeats}
            refusedSeats={refusedSeats}
            waitingAppointmentIds={waitingAppointmentIds}
            viewerUserId={viewerUserId}
            waitlistEnabled={plan.waitlistEnabled}
            batch={batch}
            batches={cards.filter((c) => c.phase !== "completed")}
            onSelectBatch={setPickedId}
            zone={zone}
          />
        }
      >
        <Facts
          facts={facts}
          className="mt-8 lg:mt-10 [@media(min-width:1700px)]:grid-cols-6"
        />
        <PlanAbout title="About this class" description={plan.description} />
        <PlanOutcomes items={plan.learningOutcomes} />
        <PlanAudience items={plan.targetAudience} />
        <DetailsSection id="dates" title="Batches and dates" full>
          <BatchSchedule
            plan={plan}
            cards={cards}
            zone={zone}
            enrolledAppointmentIds={enrolledAppointmentIds}
            unfinishedSeats={unfinishedSeats}
            refusedSeats={refusedSeats}
            waitingAppointmentIds={waitingAppointmentIds}
            viewerUserId={viewerUserId}
            selectedId={batch?.classId}
            onSelect={setPickedId}
          />
        </DetailsSection>
        <CourseContent
          items={plan.classContents}
          totalSessions={plan.totalSessions}
        />
        <PlanIncluded items={plan.whatsIncluded} />
        <PlanBefore title="Before you join" plan={plan} />
        <CoHostList
          host={plan.expertProfile}
          hostWord="teacher"
          hostRole="Teacher and host"
          collaborators={plan.collaborators}
        />
        {plan.pricePaise > 0 && (
          <ClassRefunds
            pricePaise={plan.pricePaise}
            totalSessions={plan.totalSessions}
            lateJoin={lateJoin}
          />
        )}
        <PlanQuestions faqs={plan.faqs} />
      </DetailsFrame>

      {reviews}
    </Shell>
  );
}
