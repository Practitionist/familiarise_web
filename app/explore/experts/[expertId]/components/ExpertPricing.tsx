"use client";

import Image from "next/image";
import { User } from "@prisma/client";
import type { ExpertDetailData } from "../types";
import type { SingleTimeValue } from "@/components/scheduling/SingleTimePicker";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import ConsultationPricingToggle from "./ConsultationPricingToggle";
import MentorshipPricingToggle from "./MentorshipPricingToggle";
import {
  Shield,
  Calendar,
  MessageSquare,
  RotateCcw,
  CheckCircle,
} from "lucide-react";
import { motion } from "framer-motion";
import { useRef, type MutableRefObject } from "react";
import { useStickyPanelTop } from "../hooks/useStickyPanelTop";

import { PricingOption } from "../defaults";
import { BOOKING_CARD_ID, BOOKING_PANEL_HEADING_ID } from "./BookingBottomBar";
import { PROFILE_SECTION_SCROLL_MARGIN } from "./ProfileAnchorTabs";
import { cn } from "@/utils/tailwind";
import { bookingModeBadge } from "@/lib/booking/booking-mode";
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
  userDetails: Pick<User, "image">;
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
  userDetails,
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

  const panelRef = useRef<HTMLElement>(null);
  const stickyTop = useStickyPanelTop(panelRef);

  return (
    <>
      {/* Profile Image Card — refined, no flat border; scrolls away, only the panel pins */}
      <div className="rounded-3xl overflow-hidden shadow-2xl shadow-black/30 ring-1 ring-white/10">
        <div className="aspect-[4/3] relative">
          <Image
            alt="Profile"
            className="object-cover"
            fill
            src={userDetails.image || "/placeholder.svg"}
            sizes="(max-width: 768px) 100vw, 400px"
          />
        </div>
      </div>

      {/* Pricing Card — glassmorphism dark. From xl it pins, offset so its
          last button stays on screen however tall it is. */}
      <section
        ref={panelRef}
        id={BOOKING_CARD_ID}
        aria-labelledby={BOOKING_PANEL_HEADING_ID}
        style={stickyTop === undefined ? undefined : { top: stickyTop }}
        className={cn(
          PROFILE_SECTION_SCROLL_MARGIN,
          "bg-zinc-950/90 backdrop-blur-xl rounded-3xl p-5 shadow-2xl shadow-black/40 border border-white/[0.07] ring-1 ring-white/[0.04] xl:sticky xl:top-24",
        )}
      >
        {/* Header */}
        <div className="text-center mb-4">
          <h3
            id={BOOKING_PANEL_HEADING_ID}
            tabIndex={-1}
            className="text-xl font-bold text-white focus:outline-none"
          >
            Book a Session
          </h3>
          <div className="mt-2 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 empty:hidden">
            {/* Metadata only: how this expert takes bookings, shown for consultations
                (a plan is always paid at purchase). A pause stops new 1:1 bookings and trials, so it shows on every tab. */}
            {(expertDetails.isAcceptingRequests === false ||
              (hasConsultations &&
                (!hasMentorships || activeServiceTab === "consultation"))) && (
              <span className="inline-flex items-center rounded-full border border-white/[0.1] bg-white/[0.05] px-2.5 py-0.5 text-[11px] font-medium text-zinc-300">
                {bookingModeBadge(
                  expertDetails.bookingMode,
                  expertDetails.isAcceptingRequests,
                )}
              </span>
            )}
            {nextAvailableLabel &&
              expertDetails.isAcceptingRequests !== false &&
              hasConsultations &&
              (!hasMentorships || activeServiceTab === "consultation") && (
                <p className="text-xs text-zinc-400">
                  Next available:{" "}
                  <span className="font-medium text-white">
                    {nextAvailableLabel}
                  </span>
                </p>
              )}
          </div>
        </div>

        {hasConsultations && hasMentorships ? (
          <Tabs
            value={activeServiceTab}
            onValueChange={(value) => {
              const tab = serviceTabSchema.safeParse(value);
              if (tab.success) onServiceTabChange(tab.data);
            }}
            className="w-full"
          >
            {/* Segmented pill toggle for service type */}
            <TabsList className="relative flex p-1 bg-white/[0.06] rounded-2xl border border-white/[0.08] backdrop-blur-sm mb-4 h-auto">
              {(["consultation", "mentorship"] as const).map((tab) => (
                <TabsTrigger
                  key={tab}
                  value={tab}
                  className="relative flex-1 py-2 text-xs sm:text-sm font-medium rounded-xl flex items-center justify-center gap-2 data-[state=active]:text-zinc-900 data-[state=active]:bg-transparent data-[state=active]:shadow-none text-zinc-400 transition-colors duration-300 z-10 h-auto"
                >
                  {activeServiceTab === tab && (
                    <motion.div
                      layoutId="service-type-pill"
                      className="absolute inset-0 bg-white rounded-xl shadow-sm"
                      transition={{
                        type: "spring",
                        bounce: 0.15,
                        duration: 0.35,
                      }}
                    />
                  )}
                  <span className="relative z-10 flex items-center gap-2">
                    {tab === "consultation" ? (
                      <Calendar className="w-3.5 h-3.5" />
                    ) : (
                      <MessageSquare className="w-3.5 h-3.5" />
                    )}
                    {tab === "consultation" ? "One-time" : "Mentorship"}
                  </span>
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
            autoOpenTrial={autoOpenTrial}
          />
        ) : (
          <div className="text-center py-8">
            <p className="text-zinc-400">No pricing plans available</p>
          </div>
        )}

        {/* Trust Badges — chip style */}
        <div className="mt-4 pt-4 border-t border-white/[0.06]">
          <div className="flex items-center justify-center gap-2 flex-wrap">
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.04] border border-white/[0.06] text-xs text-zinc-500">
              <Shield className="w-3 h-3" />
              Secure
            </span>
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.04] border border-white/[0.06] text-xs text-zinc-500">
              <RotateCcw className="w-3 h-3" />
              Money-back
            </span>
            <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.04] border border-white/[0.06] text-xs text-zinc-500">
              <CheckCircle className="w-3 h-3" />
              Verified
            </span>
          </div>
        </div>
      </section>
    </>
  );
}
