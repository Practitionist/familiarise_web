"use client";

import { useToast } from "@/components/ui/use-toast";
import type { ConsultantDetailData } from "./types";
import type { SingleTimeValue } from "@/components/scheduling/SingleTimePicker";
import type {
  PublicReviewSummary,
  PublicReviewsPage,
} from "@/lib/data/expert-reviews";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { motion } from "framer-motion";
import { ArrowLeft } from "lucide-react";
import { useSession } from "@/lib/auth-client";
import {
  bookTimeHref,
  consultationCheckoutHref,
} from "@/lib/booking/picked-time";
import { authHref } from "@/lib/navigation/auth-return";
import { AboutSection } from "./components/AboutSection";
import { ClassesAndWebinars } from "./components/ClassesAndWebinars";
import { DigitalProductsSection } from "./components/DigitalProductsSection";
import type { PublicProductCard } from "@/lib/data/digital-products-public";
import { ExperienceSection } from "./components/ExperienceSection";
import { ExpertPricing } from "./components/ExpertPricing";
import { PlanDetailsSnapshot } from "./components/PlanDetailsSnapshot";
import {
  planSelection,
  withPlanSelection,
  type RememberedPlans,
  type ServiceTab,
} from "@/lib/explore/plan-selection";
import { replaceUrl } from "@/lib/navigation/history";
import { ProfileHeader } from "./components/ProfileHeader";
import {
  ProfileAnchorTabs,
  PROFILE_SECTION_SCROLL_MARGIN,
} from "./components/ProfileAnchorTabs";
import { ReviewsSection } from "./components/ReviewsSection";
import { ProfileReviewComposer } from "@/components/reviews/ProfileReviewComposer";
import { useNowTick } from "@/hooks/use-now-tick";
import { calendarDayOf } from "@/lib/time/grid-zone";
import { useDisplayZone } from "@/lib/time/use-display-zone";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { useNextAvailableLabel } from "./use-next-available";
import { cn } from "@/utils/tailwind";

interface ExpertProfileClientProps {
  consultantDetails: ConsultantDetailData;
  userDetails: ConsultantDetailData["user"];
  reviews: PublicReviewsPage;
  reviewSummary: Pick<PublicReviewSummary, "breakdown">;
  digitalProducts: PublicProductCard[];
}

export function ExpertProfileClient({
  consultantDetails,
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
  const pricingRef = useRef<HTMLDivElement>(null);
  const [autoOpenTrial, setAutoOpenTrial] = useState(false);

  // The plan switcher and the pricing sidebar show the one selection the URL
  // names (`?tab=&plan=`), so a plan page's link back lands on the same plan.
  // The kind the URL doesn't name keeps the viewer's last choice of it.
  const pathname = usePathname();
  const [rememberedPlans, setRememberedPlans] = useState<RememberedPlans>({});
  const selection = planSelection(
    searchParams,
    consultantDetails.consultationPlans.map((plan) => plan.id),
    consultantDetails.mentorshipPlans.map((plan) => plan.id),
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
    consultantDetails.consultationPlans.length > 0 ||
    consultantDetails.mentorshipPlans.length > 0;

  const [selectedDuration, setSelectedDuration] = useState<number>(() =>
    consultantDetails.consultationPlans.length > 0
      ? Math.min(
          ...consultantDetails.consultationPlans.map((p) => p.durationInHours),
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

  const consulteeUserId =
    session?.user?.id && session.user.id !== consultantDetails.userId
      ? session.user.id
      : undefined;

  // The grid answer is `private, max-age=30`, so a return after a checkout
  // 409 would re-read the stale free time. Entered with `?conflict=1`, or
  // restored from the back/forward cache, the next read skips the cache once.
  const bypassCacheOnce = useRef(searchParams.get("conflict") === "1");

  const today = calendarDayOf(now, timezone);
  const nextAvailableLabel = useNextAvailableLabel({
    consultantId: consultantDetails?.id,
    today,
    now,
    timezone,
    zoneReady,
    consulteeUserId,
    durationInHours: selectedDuration,
  });

  const refreshSlots = useCallback(
    () => invalidateAvailability(queryClient, consultantDetails?.id),
    [queryClient, consultantDetails?.id],
  );

  // Handle ?action=trial or ?action=book from explore page buttons. Keyed on
  // the action alone: a plan choice rewrites the URL and must not scroll again.
  const action = searchParams.get("action");
  useEffect(() => {
    if (!action) return;

    // Small delay to let the page render before scrolling
    const timer = setTimeout(() => {
      pricingRef.current?.scrollIntoView({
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
      const activePlan = consultantDetails.consultationPlans.find(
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
            bookTimeHref(consultantDetails.id, activePlan.id, pick),
          ),
        );
        return;
      }
      router.push(checkoutUrl);
    },
    [consultantDetails, session?.user?.id, router, toast],
  );

  const handleSubscriptionBooking = useCallback(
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
      if (!consultantDetails) {
        toast({
          title: "Consultant details not found",
          variant: "destructive",
        });
        return;
      }

      // Resolve by id so plans with duplicate durations still route to the
      // exact one the user selected in the tab.
      const activePlan = consultantDetails.mentorshipPlans.find(
        (plan) => plan.id === option.id,
      );

      if (!activePlan) {
        toast({ title: "Subscription unavailable", variant: "destructive" });
        return;
      }

      const schedulingPeriodStartsAt = schedulingPeriod.startDate.toISOString();
      const schedulingPeriodEndsAt = schedulingPeriod.endDate.toISOString();

      const params = new URLSearchParams({
        schedulingPeriodStartsAt,
        schedulingPeriodEndsAt,
      });
      const checkoutUrl = `/checkout/plans/subscription/${activePlan.id}?${params.toString()}`;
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
    [consultantDetails, session?.user?.id, router, toast],
  );

  return (
    <main className="bg-muted">
      {/* Back Navigation */}
      <div className="bg-card border-b border-border">
        <div className="w-full px-4 md:px-8 lg:px-12 py-4">
          <Link
            href="/explore/experts"
            className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to Experts
          </Link>
        </div>
      </div>

      <ProfileAnchorTabs
        present={{
          about: true,
          plans: hasOneOnOnePlans,
          sessions: hasOneOnOnePlans,
          programs:
            consultantDetails.classPlans.length > 0 ||
            consultantDetails.webinarPlans.length > 0,
          products: digitalProducts.length > 0,
          reviews: consultantDetails._count.reviews > 0,
        }}
      />

      {/* Main Content Area - Profile, About, Availability + Pricing */}
      <div className="w-full px-4 md:px-8 lg:px-12 py-8 md:py-12">
        <div className="flex flex-col xl:flex-row gap-8 xl:gap-12">
          {/* Main Content */}
          <motion.div
            className="flex-1 min-w-0"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5 }}
          >
            <div className="space-y-8">
              <ProfileHeader
                userDetails={userDetails}
                consultantDetails={consultantDetails}
                reviewCount={consultantDetails._count.reviews}
              />

              <div id="about" className={PROFILE_SECTION_SCROLL_MARGIN}>
                <AboutSection
                  userDetails={userDetails}
                  consultantDetails={consultantDetails}
                />
              </div>

              <ExperienceSection
                workExperiences={userDetails.workExperiences || []}
                education={userDetails.educations || []}
                certifications={userDetails.certifications}
              />

              {hasOneOnOnePlans && (
                <div id="plans" className={PROFILE_SECTION_SCROLL_MARGIN}>
                  <PlanDetailsSnapshot
                    consultationPlans={consultantDetails.consultationPlans}
                    mentorshipPlans={consultantDetails.mentorshipPlans}
                    activeServiceTab={selection.tab}
                    onServiceTabChange={changeServiceTab}
                    selectedConsultationPlanId={selection.consultationPlanId}
                    onSelectConsultationPlanId={selectConsultationPlan}
                    selectedMentorshipPlanId={selection.mentorshipPlanId}
                    onSelectMentorshipPlanId={selectMentorshipPlan}
                  />
                </div>
              )}
            </div>
          </motion.div>

          {/* Sidebar - Pricing */}
          <motion.div
            ref={pricingRef}
            id="sessions"
            className={cn(
              PROFILE_SECTION_SCROLL_MARGIN,
              "w-full xl:w-[450px] 2xl:w-[500px] flex-shrink-0",
            )}
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.1 }}
          >
            <ExpertPricing
              userDetails={userDetails}
              consultantDetails={consultantDetails}
              handleConsultationBooking={handleConsultationBooking}
              handleSubscriptionBooking={handleSubscriptionBooking}
              displayZone={displayZone}
              consulteeUserId={consulteeUserId}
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
          </motion.div>
        </div>
      </div>

      {/* Classes & Webinars - Below main content only, not under pricing */}
      <div className="w-full px-4 md:px-8 lg:px-12 pb-8">
        <div className="flex flex-col xl:flex-row gap-8 xl:gap-12">
          <motion.div
            className="flex-1 min-w-0"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.2 }}
          >
            <div className="space-y-8">
              {(consultantDetails.classPlans.length > 0 ||
                consultantDetails.webinarPlans.length > 0) && (
                <div id="programs" className={PROFILE_SECTION_SCROLL_MARGIN}>
                  <ClassesAndWebinars
                    classPlans={consultantDetails.classPlans}
                    webinarPlans={consultantDetails.webinarPlans}
                    host={consultantDetails}
                  />
                </div>
              )}
              {digitalProducts.length > 0 && (
                <div id="products" className={PROFILE_SECTION_SCROLL_MARGIN}>
                  <DigitalProductsSection products={digitalProducts} />
                </div>
              )}
            </div>
          </motion.div>
          {/* Spacer to match pricing sidebar width */}
          <div className="hidden xl:block w-[450px] 2xl:w-[500px] flex-shrink-0" />
        </div>
      </div>

      {/* Reviews - Below main content only, not under pricing */}
      <div className="w-full px-4 md:px-8 lg:px-12 pb-12">
        <div className="flex flex-col xl:flex-row gap-8 xl:gap-12">
          <motion.div
            className="flex-1 min-w-0"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.3 }}
          >
            <ReviewsSection
              source={{ consultantId: consultantDetails.id }}
              firstPage={reviews}
              summary={reviewSummary}
              viewerSignedIn={Boolean(session?.user)}
              reviewCount={consultantDetails._count.reviews}
              publishedRating={consultantDetails.publishedRating}
              ratedReviewerCount={consultantDetails.ratedReviewerCount}
              // #1300 — a review is about the CONSULTANT, so it is written on
              // their profile. It was only ever writable from the appointment
              // detail page, which contradicted the model. A client island
              // because eligibility is a per-user answer and this page is
              // statically cached — rendering it server-side would either force
              // the page dynamic or land one viewer's eligibility in a shared
              // cache entry.
              composer={
                <ProfileReviewComposer
                  expertProfileId={consultantDetails.id}
                  consultantName={consultantDetails.user?.name ?? null}
                />
              }
            />
          </motion.div>
          {/* Spacer to match pricing sidebar width */}
          <div className="hidden xl:block w-[450px] 2xl:w-[500px] flex-shrink-0" />
        </div>
      </div>
    </main>
  );
}
