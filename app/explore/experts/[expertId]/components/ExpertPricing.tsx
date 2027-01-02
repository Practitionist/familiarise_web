"use client";

import type { ExpertDetailData } from "../types";
import type { SingleTimeValue } from "@/components/scheduling/SingleTimePicker";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import ConsultationPricingToggle from "./ConsultationPricingToggle";
import MentorshipPricingToggle from "./MentorshipPricingToggle";
import Link from "next/link";
import type { MutableRefObject } from "react";

import { PricingOption } from "../defaults";
import { BOOKING_PANEL_HEADING_ID } from "./BookingBottomBar";
import { cn } from "@/utils/tailwind";
import {
  EXPERT_PAUSED_HINT,
  bookingModeBadge,
} from "@/lib/booking/booking-mode";
import { resolveSchedulingTimezone } from "@/lib/scheduling/schedulingTimezone";
import { TEXT_LINK } from "@/components/explore/details/styles";
import type { DisplayZone } from "@/lib/time/use-display-zone";
import {
  serviceTabSchema,
  type ServiceTab,
} from "@/lib/explore/plan-selection";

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
  /** The page's one selection: chosen here, followed by the Plans section. */
  activeServiceTab: ServiceTab;
  onServiceTabChange: (tab: ServiceTab) => void;
  selectedConsultationPlanId: string;
  onSelectConsultationPlanId: (planId: string) => void;
  selectedMentorshipPlanId: string;
  onSelectMentorshipPlanId: (planId: string) => void;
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
  onServiceTabChange,
  selectedConsultationPlanId,
  onSelectConsultationPlanId,
  selectedMentorshipPlanId,
  onSelectMentorshipPlanId,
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
  const planZone = resolveSchedulingTimezone(expertDetails.user.timezone);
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
        {hasConsultations && hasMentorships ? (
          <Tabs
            value={activeServiceTab}
            onValueChange={(value) => {
              const tab = serviceTabSchema.safeParse(value);
              if (tab.success) onServiceTabChange(tab.data);
            }}
            className="w-full"
          >
            <TabsList className="relative mb-3.5 grid h-auto w-full grid-cols-2 rounded-full bg-white p-1">
              <span
                aria-hidden="true"
                className={cn(
                  "absolute bottom-1 left-1 top-1 w-[calc(50%-0.25rem)] rounded-full bg-page-deep transition-transform duration-500 ease-[cubic-bezier(.3,1.45,.5,1)] motion-reduce:transition-none",
                  activeServiceTab === "mentorship" && "translate-x-full",
                )}
              />
              {(["consultation", "mentorship"] as const).map((value) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  className="relative min-h-11 rounded-full text-[0.9375rem] font-bold text-zinc-950 focus-visible:ring-page-deep data-[state=active]:bg-transparent data-[state=active]:text-white data-[state=active]:shadow-none"
                >
                  {value === "consultation" ? "One-time" : "Mentorship"}
                </TabsTrigger>
              ))}
            </TabsList>

            <TabsContent value="consultation">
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
            </TabsContent>
            <TabsContent value="mentorship">
              <MentorshipPricingToggle
                mentorshipOptions={mentorshipOptions}
                selectedPlanId={selectedMentorshipPlanId}
                onSelectPlanId={onSelectMentorshipPlanId}
                expertDetails={expertDetails}
                handleMentorshipBooking={handleMentorshipBooking}
                timezone={displayZone.zone}
                planZone={planZone}
                autoOpenTrial={autoOpenTrial}
              />
            </TabsContent>
          </Tabs>
        ) : hasConsultations ? (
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
            onSelectPlanId={onSelectMentorshipPlanId}
            expertDetails={expertDetails}
            handleMentorshipBooking={handleMentorshipBooking}
            timezone={displayZone.zone}
            planZone={planZone}
            autoOpenTrial={autoOpenTrial}
          />
        ) : (
          <p className="py-6 text-zinc-600">
            No one-to-one sessions to book right now.
          </p>
        )}
      </div>
    </>
  );
}
