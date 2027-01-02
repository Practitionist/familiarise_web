"use client";

import { useState, useEffect } from "react";
import Image from "next/image";

import { DetailsFrame } from "@/components/explore/details/DetailsFrame";
import { Facts } from "@/components/explore/details/lists";
import { DISPLAY } from "@/components/explore/details/styles";
import { WRAP } from "@/components/marketing/Section";
import { PALETTES } from "@/components/marketing/palettes";
import { Shell } from "@/components/marketing/Shell";
import { BuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { hoursLong } from "@/lib/explore/plan-facts";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import {
  formatInViewerZone,
  UTC_ZONE,
  zoneLabel,
} from "@/lib/time/viewer-zone";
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
import { ClientWebinarRegistration } from "./ClientWebinarRegistration";
import { Countdown } from "./Countdown";
import { LiveRoom } from "./LiveRoom";
import type { UnfinishedSeat } from "@/lib/data/viewer-seats";
import type { TWebinarPlanData, TSessionStatus } from "../types";

interface WebinarDetailsProps {
  readonly plan: TWebinarPlanData;
  readonly nextSession: Date | string | undefined;
  readonly webinarId?: string;
  /** Seats held on the registration run the page chose. */
  readonly seatsTaken: number;
  /** That run's own capacity, when it overrides the plan's. */
  readonly instanceMaxParticipants: number | null;
  /** The signed-in viewer holds a seat on this webinar; read by the server. */
  readonly isRegistered: boolean;
  /** The viewer's seat whose payment is still open; read by the server. */
  readonly unfinishedSeat?: UnfinishedSeat | null;
  /** Why checkout would not sell the viewer a seat again; read by the server. */
  readonly seatRefusal?: string | null;
  /** The viewer is on this webinar's notify-me list; read by the server. */
  readonly isWaiting: boolean;
  /** Who the server rendered for, so the client can refresh on a mismatch. */
  readonly viewerUserId: string | null;
  /** The plan's reviews, streamed by the server as the page's closing band. */
  readonly reviews?: React.ReactNode;
}

/** A time in the page's zone, labelled the way the rest of the product names it ("IST"). */
function zonedIn(timeZone: string) {
  return (date: Date, pattern: string) =>
    `${formatInViewerZone(date, timeZone, pattern)} ${zoneLabel(date, timeZone)}`;
}

export function WebinarDetails({
  plan,
  nextSession,
  webinarId,
  seatsTaken,
  instanceMaxParticipants,
  isRegistered,
  unfinishedSeat,
  seatRefusal,
  isWaiting,
  viewerUserId,
  reviews,
}: WebinarDetailsProps) {
  const [browserZone, setBrowserZone] = useState<string | null>(null);
  useEffect(() => {
    setBrowserZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  }, []);
  // The zone the registration panel prints in, so the page reads one way.
  const viewer = useViewerZone(browserZone);
  const timeZone = browserZone ? viewer.zone : UTC_ZONE;
  let sessionStatus: TSessionStatus = "To be announced";
  let formattedNextSessionDisplay = "To be announced";

  const zoned = zonedIn(timeZone);
  if (
    nextSession &&
    plan.durationInHours !== null &&
    plan.durationInHours !== undefined
  ) {
    const sessionStart = new Date(nextSession);
    const durationInMilliseconds = plan.durationInHours * 60 * 60 * 1000;
    const sessionEnd = new Date(
      sessionStart.getTime() + durationInMilliseconds,
    );
    const now = new Date();

    if (now > sessionEnd) {
      sessionStatus = "Completed";
      formattedNextSessionDisplay = `Ended on ${zoned(sessionEnd, "MMMM d, yyyy 'at' h:mm a")}`;
    } else if (now >= sessionStart && now <= sessionEnd) {
      sessionStatus = "Happening Now";
      formattedNextSessionDisplay = `Ends at ${zoned(sessionEnd, "h:mm a")}`;
    } else if (now < sessionStart) {
      sessionStatus = "Upcoming";
      formattedNextSessionDisplay = zoned(
        sessionStart,
        "MMMM d, yyyy 'at' h:mm a",
      );
    }
  } else if (nextSession) {
    sessionStatus = "Upcoming";
    formattedNextSessionDisplay = zoned(
      new Date(nextSession),
      "MMMM d, yyyy 'at' h:mm a",
    );
  }

  const startsAt = nextSession ? new Date(nextSession) : null;
  const running =
    sessionStatus === "Happening Now" || sessionStatus === "Completed";
  const duration = plan.durationInHours
    ? hoursLong(plan.durationInHours)
    : null;

  const facts = [
    {
      label: running ? "Status" : "Next session",
      value:
        startsAt && !running
          ? formatInViewerZone(startsAt, timeZone, "EEE d MMM")
          : formattedNextSessionDisplay,
    },
    ...(startsAt && !running
      ? [
          {
            label: "Time",
            value: `${formatInViewerZone(startsAt, timeZone, "h:mm a")} ${zoneLabel(startsAt, timeZone)}`,
          },
        ]
      : []),
    ...(duration ? [{ label: "Duration", value: duration }] : []),
    { label: "Participants", value: `${plan.maxParticipants} max` },
    { label: "Format", value: "Live online" },
    { label: "Language", value: plan.language ?? "English" },
    { label: "Level", value: planLevelLabel(plan.level) },
    ...(plan.recordingEnabled
      ? [{ label: "Recording", value: "Up to the host" }]
      : []),
  ];

  const present = planSectionsPresent(plan);
  const menu = menuOf([
    { id: "about", label: "About", present: present.about },
    { id: "room", label: "The live room", present: true },
    { id: "learn", label: "What you learn", present: present.learn },
    { id: "included", label: "Included", present: present.included },
    {
      id: "people",
      label: "Host and team",
      present: !!plan.expertProfile || (plan.collaborators?.length ?? 0) > 0,
    },
    { id: "questions", label: "Questions", present: present.questions },
    { id: "reviews", label: "Reviews", present: !!reviews },
  ]);

  return (
    <Shell palette={PALETTES.ink}>
      <header className="relative isolate bg-page-deep text-white">
        {plan.imageUrl ? (
          <>
            <Image
              src={plan.imageUrl}
              alt=""
              fill
              priority
              sizes="100vw"
              className="-z-20 object-cover"
            />
            <div className="absolute inset-0 -z-10 bg-gradient-to-b from-[#1d061f]/85 via-[#1d061f]/65 to-[#1d061f]/95" />
          </>
        ) : (
          <div className="absolute inset-0 -z-10 bg-[radial-gradient(ellipse_70%_80%_at_85%_10%,#7a2257,transparent_70%)]" />
        )}
        <div className={cn(WRAP, "pb-[clamp(1.75rem,4vw,3.5rem)] pt-3.5")}>
          <PlanCrumb plan={plan} />
          <div className="mt-[clamp(2.5rem,6vw,5.625rem)] grid items-end gap-x-[4vw] gap-y-6 md:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
            <div className="min-w-0">
              <p className="mb-3.5 flex flex-wrap items-center gap-x-4 font-bold">
                <span>Webinar</span>
                <span className="border-l-2 border-current pl-4">
                  {sessionStatus === "Happening Now"
                    ? "Happening now"
                    : sessionStatus}
                </span>
              </p>
              <h1
                className={cn(
                  DISPLAY,
                  "max-w-[9em] text-balance break-words text-[clamp(2.75rem,7vw,11.25rem)] leading-none",
                )}
              >
                {plan.title}
              </h1>
              {plan.subtitle && (
                <p className="mt-4 max-w-[36em] text-fluid-lg">
                  {plan.subtitle}
                </p>
              )}
              <p className="mt-3 flex flex-wrap items-center gap-x-4">
                <b className="whitespace-nowrap font-headline text-4xl font-extrabold">
                  <BuyerPrice
                    paise={plan.pricePaise}
                    noteClassName="text-white/70"
                  />
                </b>
                {duration && <span>{duration}</span>}
                <PlanScoreLine
                  publishedRating={plan.publishedRating}
                  ratedReviewerCount={plan.ratedReviewerCount}
                />
              </p>
            </div>
            {startsAt ? (
              <p className="order-first whitespace-nowrap font-headline text-[clamp(10rem,23vw,28rem)] font-extrabold leading-[0.8] tracking-[-0.08em] text-page-line md:order-none md:text-right">
                {formatInViewerZone(startsAt, timeZone, "d")}
                <span className="block text-[clamp(2.125rem,4vw,3.75rem)] leading-snug tracking-[-0.03em] text-page-soft">
                  {formatInViewerZone(startsAt, timeZone, "EEE · MMM yyyy")}
                </span>
              </p>
            ) : (
              <p className="font-headline text-[clamp(3.5rem,8vw,8rem)] font-extrabold leading-none text-page-line md:text-right">
                To be announced
              </p>
            )}
          </div>
          <div className="mt-9 min-h-[7.5rem] border-t-[1.5px] border-white/30 pt-5">
            {startsAt && sessionStatus === "Upcoming" ? (
              <Countdown startsAt={startsAt.toISOString()} />
            ) : (
              <>
                <p className="font-bold">{formattedNextSessionDisplay}</p>
                <p className="font-headline text-[clamp(2.875rem,7vw,6rem)] font-extrabold leading-tight text-page-soft">
                  {sessionStatus === "Happening Now" && "Live now"}
                  {sessionStatus === "Completed" && "Ended"}
                  {sessionStatus === "To be announced" && "Opening soon"}
                </p>
              </>
            )}
          </div>
        </div>
      </header>

      <DetailsFrame
        menu={menu}
        menuLabel="Sections"
        panel={
          <ClientWebinarRegistration
            webinarPlanId={plan.id}
            webinarId={webinarId}
            pricePaise={plan.pricePaise}
            currency={SETTLEMENT_CURRENCY}
            nextSessionDate={startsAt ?? undefined}
            sessionStatus={sessionStatus}
            isRegistered={isRegistered}
            unfinishedSeat={unfinishedSeat}
            seatRefusal={seatRefusal}
            isWaiting={isWaiting}
            viewerUserId={viewerUserId}
            waitlistEnabled={plan.waitlistEnabled}
            seatsTaken={seatsTaken}
            maxParticipants={plan.maxParticipants ?? 100}
            instanceMaxParticipants={instanceMaxParticipants}
            refundWindowHours={plan.refundWindowHours}
          />
        }
      >
        <Facts facts={facts} className="mt-8 lg:mt-10" />
        <PlanAbout title="About this webinar" description={plan.description} />
        <LiveRoom />
        <PlanOutcomes items={plan.learningOutcomes} />
        <PlanAudience items={plan.targetAudience} />
        <PlanIncluded items={plan.whatsIncluded} />
        <PlanBefore title="Before you come" plan={plan} />
        <CoHostList
          host={plan.expertProfile}
          collaborators={plan.collaborators}
        />
        <PlanQuestions faqs={plan.faqs} />
      </DetailsFrame>

      {reviews}
    </Shell>
  );
}
