"use client";

import { useToast } from "@/components/ui/use-toast";
import type { ExpertDetailData } from "./types";
import type { SingleTimeValue } from "@/components/scheduling/SingleTimePicker";
import type {
  PublicReviewSummary,
  PublicReviewsPage,
} from "@/lib/data/expert-reviews";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useSession } from "@/lib/auth-client";
import {
  bookTimeHref,
  consultationCheckoutHref,
} from "@/lib/booking/picked-time";
import { authHref } from "@/lib/navigation/auth-return";
import { aboutContent, AboutSection } from "./components/AboutSection";
import { ClassesAndWebinars } from "./components/ClassesAndWebinars";
import { ProfileProducts } from "./components/ProfileProducts";
import type { PublicProductCard } from "@/lib/data/digital-products-public";
import { ExperienceSection } from "./components/ExperienceSection";
import { ExpertPricing } from "./components/ExpertPricing";
import {
  BookingBottomBar,
  BOOKING_CARD_ID,
} from "./components/BookingBottomBar";
import { bookingBlockFor } from "./components/booking-access";
import { ChosenPlan } from "./components/ChosenPlan";
import { AvailabilitySection } from "./components/AvailabilitySection";
import { HowBookingWorks } from "./components/HowBookingWorks";
import { weeklyHours } from "@/lib/explore/weekly-hours";
import { zoneDisplayLabel } from "@/lib/time/viewer-zone";
import {
  planSelection,
  withPlanSelection,
  type RememberedPlans,
  type ServiceTab,
} from "@/lib/explore/plan-selection";
import { replaceUrl } from "@/lib/navigation/history";
import { ProfileHeader } from "./components/ProfileHeader";
import { ReviewsSection } from "./components/ReviewsSection";
import { ProfileReviewComposer } from "@/components/reviews/ProfileReviewComposer";
import { useNowTick } from "@/hooks/use-now-tick";
import { calendarDayOf } from "@/lib/time/grid-zone";
import { useDisplayZone } from "@/lib/time/use-display-zone";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { useNextAvailableLabel } from "./use-next-available";
import { Shell } from "@/components/marketing/Shell";
import { PALETTES } from "@/components/marketing/palettes";
import {
  DetailsFrame,
  DetailsPanel,
} from "@/components/explore/details/DetailsFrame";
import { menuOf } from "@/app/explore/programs/plans/components/PlanSections";
import { hoursShort } from "@/lib/explore/plan-facts";
import { planDurationText } from "@/lib/offerings/plan-length-copy";

interface ExpertProfileClientProps {
  expertDetails: ExpertDetailData;
  userDetails: ExpertDetailData["user"];
  reviews: PublicReviewsPage;
  reviewSummary: Pick<PublicReviewSummary, "breakdown">;
  digitalProducts: PublicProductCard[];
}

export function ExpertProfileClient({
  expertDetails,
  userDetails,
  reviews,
  reviewSummary,
  digitalProducts,
}: ExpertProfileClientProps) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { data: session, isPending: isSessionPending } = useSession();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [autoOpenTrial, setAutoOpenTrial] = useState(false);

  // The plan switcher and the pricing sidebar show the one selection the URL
  // names (`?tab=&plan=`), so a plan page's link back lands on the same plan.
  // The kind the URL doesn't name keeps the viewer's last choice of it.
  const pathname = usePathname();
  const [rememberedPlans, setRememberedPlans] = useState<RememberedPlans>({});
  const selection = planSelection(
    searchParams,
    expertDetails.consultationPlans.map((plan) => plan.id),
    expertDetails.mentorshipPlans.map((plan) => plan.id),
    rememberedPlans,
  );
  const writeSelection = useCallback(
    (tab: ServiceTab, planId: string) =>
      replaceUrl(
        withPlanSelection(pathname, window.location.search, tab, planId),
      ),
    [pathname],
  );
  const selectConsultationPlan = useCallback(
    (planId: string) => {
      setRememberedPlans((plans) => ({ ...plans, consultation: planId }));
      writeSelection("consultation", planId);
    },
    [writeSelection],
  );
  const selectMentorshipPlan = useCallback(
    (planId: string) => {
      setRememberedPlans((plans) => ({ ...plans, mentorship: planId }));
      writeSelection("mentorship", planId);
    },
    [writeSelection],
  );
  const changeServiceTab = (tab: ServiceTab) =>
    writeSelection(
      tab,
      tab === "consultation"
        ? selection.consultationPlanId
        : selection.mentorshipPlanId,
    );
  const hasOneOnOnePlans =
    expertDetails.consultationPlans.length > 0 ||
    expertDetails.mentorshipPlans.length > 0;

  const [selectedDuration, setSelectedDuration] = useState<number>(() =>
    expertDetails.consultationPlans.length > 0
      ? Math.min(
          ...expertDetails.consultationPlans.map((p) => p.durationInHours),
        )
      : 1,
  );

  // Every time on the page is drawn in the VIEWER's profile zone, switchable
  // to the device zone. Reads wait for the session and the device zone so the
  // first request is already in the right zone.
  const displayZone = useDisplayZone(session?.user?.timezone ?? null);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const zoneReady = mounted && !isSessionPending;
  const timezone = displayZone.zone;
  const now = useNowTick(60_000);

  const learnerUserId =
    session?.user?.id && session.user.id !== expertDetails.userId
      ? session.user.id
      : undefined;

  // The grid answer is `private, max-age=30`, so a return after a checkout
  // 409 would re-read the stale free time. Entered with `?conflict=1`, or
  // restored from the back/forward cache, the next read skips the cache once.
  const bypassCacheOnce = useRef(searchParams.get("conflict") === "1");

  const today = calendarDayOf(now, timezone);
  const nextAvailableLabel = useNextAvailableLabel({
    expertId: expertDetails?.id,
    today,
    now,
    timezone,
    zoneReady,
    learnerUserId,
    durationInHours: selectedDuration,
  });

  const refreshSlots = useCallback(
    () => invalidateAvailability(queryClient, expertDetails?.id),
    [queryClient, expertDetails?.id],
  );

  // Handle ?action=trial or ?action=book from explore page buttons. Keyed on
  // the action alone: a plan choice rewrites the URL and must not scroll again.
  const action = searchParams.get("action");
  useEffect(() => {
    if (!action) return;

    // Small delay to let the page render before scrolling
    const timer = setTimeout(() => {
      document.getElementById(BOOKING_CARD_ID)?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
      if (action === "trial") {
        setAutoOpenTrial(true);
      }
    }, 500);
    return () => clearTimeout(timer);
  }, [action]);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      bypassCacheOnce.current = true;
      void refreshSlots();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [refreshSlots]);

  const handleConsultationBooking = useCallback(
    (consultationPlanId: string, pick: SingleTimeValue) => {
      const activePlan = expertDetails.consultationPlans.find(
        (plan) => plan.id === consultationPlanId,
      );
      if (!activePlan) {
        toast({ title: "Consultation unavailable", variant: "destructive" });
        return;
      }

      const checkoutUrl = consultationCheckoutHref(activePlan.id, pick);
      // Guests go through sign-in explicitly, carrying the full checkout URL
      // (plan and time) as the callback, so the purchase resumes untouched.
      if (!session?.user?.id) {
        router.push(
          authHref(
            "signin",
            checkoutUrl,
            bookTimeHref(expertDetails.id, activePlan.id, pick),
          ),
        );
        return;
      }
      router.push(checkoutUrl);
    },
    [expertDetails, session?.user?.id, router, toast],
  );

  const handleMentorshipBooking = useCallback(
    async (
      option: {
        id: string;
        title: string;
        pricePaise: number;
        duration: string;
        durationInMonths?: number;
      },
      schedulingPeriod: { startDate: Date; endDate: Date },
    ) => {
      if (!expertDetails) {
        toast({
          title: "Expert details not found",
          variant: "destructive",
        });
        return;
      }

      // Resolve by id so plans with duplicate durations still route to the
      // exact one the user selected in the tab.
      const activePlan = expertDetails.mentorshipPlans.find(
        (plan) => plan.id === option.id,
      );

      if (!activePlan) {
        toast({ title: "Mentorship unavailable", variant: "destructive" });
        return;
      }

      const schedulingPeriodStartsAt = schedulingPeriod.startDate.toISOString();
      const schedulingPeriodEndsAt = schedulingPeriod.endDate.toISOString();

      const params = new URLSearchParams({
        schedulingPeriodStartsAt,
        schedulingPeriodEndsAt,
      });
      const checkoutUrl = `/checkout/plans/mentorship/${activePlan.id}?${params.toString()}`;
      // #booking-journey — same explicit guest handoff as consultations: the
      // checkout URL (plan + scheduling period) becomes the auth callback so
      // the purchase resumes untouched after sign-in/sign-up/onboarding.
      // SPA navigation (router.push) so the client bundle stays warm.
      if (!session?.user?.id) {
        router.push(
          `/auth/signin?callbackUrl=${encodeURIComponent(checkoutUrl)}`,
        );
        return;
      }
      router.push(checkoutUrl);
    },
    [expertDetails, session?.user?.id, router, toast],
  );

  const hasPrograms =
    expertDetails.classPlans.length > 0 ||
    expertDetails.webinarPlans.length > 0;
  const selectedConsultation =
    selection.tab === "consultation"
      ? expertDetails.consultationPlans.find(
          (plan) => plan.id === selection.consultationPlanId,
        )
      : undefined;
  const selectedMentorship =
    selection.tab === "mentorship"
      ? expertDetails.mentorshipPlans.find(
          (plan) => plan.id === selection.mentorshipPlanId,
        )
      : undefined;
  const selectedPlan = selectedConsultation ?? selectedMentorship;
  const blocked = bookingBlockFor(session?.user, expertDetails.id);
  const unavailable =
    expertDetails.isAcceptingRequests === false ||
    (Boolean(selectedMentorship) && expertDetails.planClientsFull === true);

  // Only a weekly schedule repeats, and a paused expert has no hours to offer.
  const week =
    hasOneOnOnePlans &&
    expertDetails.isAcceptingRequests &&
    expertDetails.scheduleType === "WEEKLY"
      ? weeklyHours(expertDetails.availabilityWindowsWeekly, timezone, now)
      : [];

  const menu = menuOf([
    {
      id: "about",
      label: "About",
      present: aboutContent(expertDetails).present,
    },
    { id: "plans", label: "Plans", present: hasOneOnOnePlans },
    { id: "availability", label: "Availability", present: week.length > 0 },
    { id: "programs", label: "Programs", present: hasPrograms },
    { id: "products", label: "Products", present: digitalProducts.length > 0 },
    {
      id: "reviews",
      label: "Reviews",
      present: expertDetails._count.reviews > 0,
    },
  ]);

  return (
    <Shell palette={PALETTES.wine}>
      <ProfileHeader
        userDetails={userDetails}
        expertDetails={expertDetails}
        reviewCount={expertDetails._count.reviews}
      />

      <DetailsFrame
        menu={menu}
        menuLabel="Profile sections"
        before={
          <>
            <AboutSection
              userDetails={userDetails}
              expertDetails={expertDetails}
            />
            <ExperienceSection
              workExperiences={userDetails.workExperiences || []}
              education={userDetails.educations || []}
              certifications={userDetails.certifications}
              achievements={expertDetails.achievements}
            />
            <ChosenPlan
              consultationPlans={expertDetails.consultationPlans}
              mentorshipPlans={expertDetails.mentorshipPlans}
              kind={selection.tab}
              planId={selectedPlan?.id ?? ""}
            />
          </>
        }
        panel={
          <DetailsPanel id={BOOKING_CARD_ID} label="Book a session">
            <ExpertPricing
              expertDetails={expertDetails}
              handleConsultationBooking={handleConsultationBooking}
              handleMentorshipBooking={handleMentorshipBooking}
              displayZone={displayZone}
              learnerUserId={learnerUserId}
              bypassRef={bypassCacheOnce}
              autoOpenTrial={autoOpenTrial}
              onRefreshSlots={refreshSlots}
              onDurationChange={setSelectedDuration}
              nextAvailableLabel={nextAvailableLabel}
              activeServiceTab={selection.tab}
              onServiceTabChange={changeServiceTab}
              selectedConsultationPlanId={selection.consultationPlanId}
              onSelectConsultationPlanId={selectConsultationPlan}
              selectedMentorshipPlanId={selection.mentorshipPlanId}
              onSelectMentorshipPlanId={selectMentorshipPlan}
            />
          </DetailsPanel>
        }
      >
        <AvailabilitySection
          week={week}
          zoneLabel={zoneDisplayLabel(now, timezone)}
        />
        {selectedPlan && expertDetails.isAcceptingRequests && (
          <HowBookingWorks
            kind={selection.tab}
            mode={expertDetails.bookingMode}
          />
        )}
        {hasPrograms && (
          <ClassesAndWebinars
            classPlans={expertDetails.classPlans}
            webinarPlans={expertDetails.webinarPlans}
            host={expertDetails}
          />
        )}
        <ProfileProducts products={digitalProducts} />
      </DetailsFrame>

      <ReviewsSection
        source={{ expertId: expertDetails.id }}
        firstPage={reviews}
        summary={reviewSummary}
        viewerSignedIn={Boolean(session?.user)}
        reviewCount={expertDetails._count.reviews}
        publishedRating={expertDetails.publishedRating}
        ratedReviewerCount={expertDetails.ratedReviewerCount}
        // A review is about the expert, so it is written on their profile. A
        // client island: eligibility is per viewer and this page is cached.
        composer={
          <ProfileReviewComposer
            expertProfileId={expertDetails.id}
            expertName={expertDetails.user?.name ?? null}
          />
        }
      />

      <BookingBottomBar
        plan={
          selectedPlan && !blocked
            ? {
                title: selectedPlan.title,
                pricePaise: selectedPlan.pricePaise,
                length: selectedConsultation
                  ? hoursShort(selectedConsultation.durationInHours)
                  : selectedMentorship && planDurationText(selectedMentorship),
              }
            : null
        }
        action={unavailable ? "See options" : "See times"}
      />
    </Shell>
  );
}
