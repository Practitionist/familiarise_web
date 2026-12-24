"use client";

import type { ExpertDetailData } from "../types";
import type { SingleTimeValue } from "@/components/scheduling/SingleTimePicker";
import ConsultationPricingToggle from "./ConsultationPricingToggle";
import MentorshipPricingToggle from "./MentorshipPricingToggle";
import Link from "next/link";
import { useEffect, useState, type MutableRefObject } from "react";

import { PricingOption } from "../defaults";
import { BOOKING_PANEL_HEADING_ID } from "./BookingBottomBar";
import { cn } from "@/utils/tailwind";
import {
  EXPERT_PAUSED_HINT,
  bookingModeBadge,
} from "@/lib/booking/booking-mode";
import { TEXT_LINK } from "@/components/explore/details/styles";
import type { DisplayZone } from "@/lib/time/use-display-zone";
import type { ServiceTab } from "@/lib/explore/plan-selection";

type ConsultationRow = ExpertDetailData["consultationPlans"][number];
type MentorshipRow = ExpertDetailData["mentorshipPlans"][number];

// Rows from the detail fetcher, already in length order, with pricePaise a number.
const consultationOption = (plan: ConsultationRow): PricingOption => ({
  id: plan.id,
  title: plan.title,
  description: plan.subtitle ?? "",
  pricePaise: plan.pricePaise,
  duration: `${plan.durationInHours} hour${plan.durationInHours === 1 ? "" : "s"}`,
  durationInHours: plan.durationInHours,
});

const mentorshipOption = (plan: MentorshipRow): PricingOption => ({
  id: plan.id,
  title: plan.title,
  description: plan.subtitle ?? "",
  pricePaise: plan.pricePaise,
  duration: `${plan.durationInMonths}`,
  durationInMonths: plan.durationInMonths,
  durationInWeeks: plan.durationInWeeks,
  totalSessions: plan.totalSessions,
  sessionsPerWeek: plan.sessionsPerWeek,
  sessionDurationInHours: plan.sessionDurationInHours,
});

/** The way to the other plans, while they are off the screen. */
function OtherPlansLink({ count }: Readonly<{ count: number }>) {
  const [plansInView, setPlansInView] = useState(false);
  useEffect(() => {
    const plans = document.getElementById("plans");
    if (!plans) return;
    const observer = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) setPlansInView(last.isIntersecting);
    });
    observer.observe(plans);
    return () => observer.disconnect();
  }, []);
  if (count < 2) return null;
  return (
    <a href="#plans" className={cn(TEXT_LINK, plansInView && "invisible")}>
      See all {count} plans
    </a>
  );
}

interface ExpertPricingProps {
  expertDetails: ExpertDetailData;
  handleConsultationBooking: (
    consultationPlanId: string,
    pick: SingleTimeValue,
  ) => void;
  handleMentorshipBooking: (
    option: PricingOption,
    schedulingPeriod: { startDate: Date; endDate: Date },
  ) => Promise<void>;
  displayZone: DisplayZone;
  learnerUserId?: string;
  bypassRef?: MutableRefObject<boolean>;
  autoOpenTrial?: boolean;
  onRefreshSlots?: () => void;
  onDurationChange?: (durationInHours: number) => void;
  /** The earliest bookable time for the selected duration, already formatted in the viewer's zone. */
  nextAvailableLabel?: string | null;
  /** The page's one selection, made in the Plans section. */
  activeServiceTab: ServiceTab;
  selectedConsultationPlanId: string;
  onSelectConsultationPlanId: (planId: string) => void;
  selectedMentorshipPlanId: string;
}

export function ExpertPricing({
  expertDetails,
  handleConsultationBooking,
  handleMentorshipBooking,
  displayZone,
  learnerUserId,
  bypassRef,
  autoOpenTrial,
  onRefreshSlots,
  onDurationChange,
  nextAvailableLabel,
  activeServiceTab,
  selectedConsultationPlanId,
  onSelectConsultationPlanId,
  selectedMentorshipPlanId,
}: Readonly<ExpertPricingProps>) {
  const consultationOptions =
    expertDetails.consultationPlans.map(consultationOption);
  const mentorshipOptions = expertDetails.mentorshipPlans.map(mentorshipOption);

  const hasConsultations = consultationOptions.length > 0;
  const hasMentorships = mentorshipOptions.length > 0;

  const tab: ServiceTab =
    hasMentorships && (activeServiceTab === "mentorship" || !hasConsultations)
      ? "mentorship"
      : "consultation";
  const paused = expertDetails.isAcceptingRequests === false;

  return (
    <>
      <h2
        id={BOOKING_PANEL_HEADING_ID}
        tabIndex={-1}
        className="font-headline text-[1.875rem] font-extrabold leading-tight tracking-[-0.03em] focus:outline-none"
      >
        Book a session
      </h2>
      {/* How this expert takes bookings, shown for consultations (a plan is
          always paid at purchase). A pause stops new 1:1 bookings and trials,
          so it shows on every tab. */}
      {(paused || (hasConsultations && tab === "consultation")) && (
        <p className="font-bold">
          {bookingModeBadge(
            expertDetails.bookingMode,
            expertDetails.isAcceptingRequests,
          )}
        </p>
      )}
      {nextAvailableLabel &&
        !paused &&
        hasConsultations &&
        tab === "consultation" && (
          <p>
            Next available: <span>{nextAvailableLabel}</span>
          </p>
        )}
      {paused && (
        <div className="mt-3 rounded-r-xl border-l-4 border-page-deep bg-white px-3.5 py-3">
          <p>{EXPERT_PAUSED_HINT}</p>
          <Link href="/explore/experts" className={TEXT_LINK}>
            See other experts
          </Link>
        </div>
      )}
      <div className="mt-3.5">
        {tab === "consultation" && hasConsultations ? (
          <ConsultationPricingToggle
            consultationOptions={consultationOptions}
            selectedPlanId={selectedConsultationPlanId}
            onSelectPlanId={onSelectConsultationPlanId}
            expertDetails={expertDetails}
            handleConsultationBooking={handleConsultationBooking}
            displayZone={displayZone}
            learnerUserId={learnerUserId}
            bypassRef={bypassRef}
            onRefreshSlots={onRefreshSlots}
            onDurationChange={onDurationChange}
          />
        ) : hasMentorships ? (
          <MentorshipPricingToggle
            mentorshipOptions={mentorshipOptions}
            selectedPlanId={selectedMentorshipPlanId}
            expertDetails={expertDetails}
            handleMentorshipBooking={handleMentorshipBooking}
            timezone={displayZone.zone}
            autoOpenTrial={autoOpenTrial}
          />
        ) : (
          <p className="py-6 text-zinc-600">
            No one-to-one sessions to book right now.
          </p>
        )}
      </div>

      <OtherPlansLink
        count={consultationOptions.length + mentorshipOptions.length}
      />
    </>
  );
}
