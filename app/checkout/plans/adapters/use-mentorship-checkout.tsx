"use client";

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CancellationPolicyNote } from "@/components/booking/CancellationPolicyNote";
import {
  PLAN_EMAIL_SUPPORT_LABEL,
  planLevelLabel,
} from "@/lib/labels/plan-labels";
import {
  planDurationText,
  planPriceLabel,
} from "@/lib/offerings/plan-length-copy";
import { chooseAnotherTimeHref } from "@/app/explore/experts/[expertId]/hooks/useChooseAnotherTime";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import {
  planFeasibilitySchema,
  NOT_PLACEABLE_MESSAGE,
  mentorshipCheckoutBlocked,
  mentorshipCheckoutBlockedLabel,
} from "@/schemas/plan-feasibility";
import { PLAN_CLIENTS_FULL_MESSAGE } from "@/schemas/plan-clients";
import {
  mentorshipSearchParamsSchema,
  type MentorshipSearchParams,
} from "@/schemas/checkout";

import type { ExpertProfile, MentorshipPlan } from "@prisma/client";

import {
  CheckoutDetailRow,
  CheckoutWhen,
  hoursText,
} from "@/app/checkout/components/CheckoutSplit";
import {
  type CheckoutPlanAdapter,
  type CheckoutSearchParams,
} from "../components/PlanCheckoutShell";
import { firstCycleWindow, planTotalHours } from "@/lib/booking/entitlement";
import { CheckoutTotalNotes } from "../components/CheckoutTotals";
import { reportPaymentsError } from "../utils";
import { firstCycleLines } from "./first-cycle-lines";
import {
  loadErrorMessage,
  planIncludes,
  planLoadError,
  searchParamsKey,
} from "./shared";

// pricePaise arrives as number: extended client + JSON serialization
type MentorshipPlanWithExpert = Omit<MentorshipPlan, "pricePaise"> & {
  pricePaise: number;
  expertProfile: ExpertProfile & {
    user: {
      id: string;
      name: string;
      email: string;
      image: string;
      workExperiences?: Array<{
        company: string;
        companyDomain: string | null;
        isCurrent: boolean;
      }>;
    };
  };
};

type MentorshipResponse = {
  data: MentorshipPlanWithExpert;
};

const DATE_PATTERN = "d MMM yyyy";

const START_PASSED =
  "The start date has passed. Please go back and pick a new one.";

function confirmationText(data: {
  isZeroAmountPayment?: boolean;
  isMockPayment?: boolean;
}): string {
  if (data.isZeroAmountPayment) {
    return "Nothing to pay. Your mentorship is now active.";
  }
  if (data.isMockPayment) {
    return "Mock payment processed. Your mentorship is now active. Check your dashboard for details.";
  }
  return "Your mentorship is now active. Check your dashboard for details.";
}

export function useMentorshipCheckout(
  planId: string,
  searchParams: CheckoutSearchParams,
): CheckoutPlanAdapter {
  const viewer = useViewerZone();
  const [staleError, setStaleError] = useState<string | null>(null);

  const validatedSearchParams = useMemo((): MentorshipSearchParams | null => {
    const result = mentorshipSearchParamsSchema.safeParse(searchParams);
    return result.success ? result.data : null;
  }, [searchParams]);
  const searchParamsString = useMemo(
    () => searchParamsKey(searchParams),
    [searchParams],
  );

  const checkoutPlanQuery = useQuery({
    queryKey: ["checkout-plan", planId, searchParamsString],
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<MentorshipResponse> => {
      const response = await fetch(`/api/plans/mentorships/${planId}`);
      if (!response.ok) {
        throw planLoadError(response.status);
      }
      const data = await response.json();
      if (!data.data.expertProfile?.user) {
        throw new Error("Expert details not found");
      }
      return data;
    },
  });
  const planData = checkoutPlanQuery.data ?? null;
  const plan = planData?.data;
  const expertDetails = plan?.expertProfile;

  useEffect(() => {
    if (checkoutPlanQuery.error) {
      reportPaymentsError(checkoutPlanQuery.error);
      console.error("Error fetching plan data:", checkoutPlanQuery.error);
    }
  }, [checkoutPlanQuery.error]);

  // Derive a default start when the buyer arrives without one (the plan-detail
  // "Subscribe" link is bare), so the payment controls always render. Only the
  // START travels: the window is the first cycle and the server derives it in
  // the expert's zone; a client end is ignored there, so none is minted.
  const effectiveSearchParams = useMemo((): MentorshipSearchParams | null => {
    if (!validatedSearchParams) return null;
    const { schedulingPeriodEndsAt: _ignored, ...rest } = validatedSearchParams;
    return {
      ...rest,
      schedulingPeriodStartsAt:
        rest.schedulingPeriodStartsAt ?? new Date().toISOString(),
    };
  }, [validatedSearchParams]);

  // The expert's room for this cadence over the first weeks, counting today's
  // bookings. Advisory: checkout itself refuses only an empty first week.
  const feasibilityQuery = useQuery({
    queryKey: [
      "plan-feasibility",
      planId,
      effectiveSearchParams?.schedulingPeriodStartsAt ?? null,
      effectiveSearchParams?.renewsMentorshipId ?? null,
    ],
    enabled: Boolean(planId && effectiveSearchParams?.schedulingPeriodStartsAt),
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const query = new URLSearchParams();
      const startsAt = effectiveSearchParams?.schedulingPeriodStartsAt;
      if (startsAt) query.set("startsAt", startsAt);
      const renewsMentorshipId = effectiveSearchParams?.renewsMentorshipId;
      if (renewsMentorshipId) {
        query.set("renewsMentorshipId", renewsMentorshipId);
      }
      const params = query.toString();
      const qs = params ? `?${params}` : "";
      const response = await fetch(
        `/api/plans/mentorships/${planId}/feasibility${qs}`,
      );
      if (!response.ok) return null;
      return planFeasibilitySchema.parse(await response.json());
    },
  });
  const feasibility = feasibilityQuery.data ?? null;
  const isRenewal = !!effectiveSearchParams?.renewsMentorshipId;
  // The read judged a renewal's own weeks only when it returned the renewal's start.
  const unjudgedRenewal = isRenewal && !feasibility?.renewalStartsAt;
  const firstWeekBlocked =
    !unjudgedRenewal && feasibility?.firstWeekPlaceable === 0;

  // The first cycle in the zone the server cuts it in (the expert's scheduling
  // zone, from the feasibility read), so the buyer reads the dates it stores.
  const cycleZone = feasibility?.zone ?? null;
  const startIso = effectiveSearchParams?.schedulingPeriodStartsAt;
  // A renewal shows the start the server stores (the renewed plan's end), never the sent one.
  const shownStartIso = isRenewal
    ? (feasibility?.renewalStartsAt ?? null)
    : (startIso ?? null);
  const sessionsPerWeekTerm = plan?.sessionsPerWeek ?? 1;
  const durationInMonthsTerm = plan?.durationInMonths ?? 1;
  const firstCycle = useMemo(
    () =>
      cycleZone && plan && shownStartIso
        ? firstCycleLines(
            shownStartIso,
            {
              sessionsPerWeek: sessionsPerWeekTerm,
              durationInMonths: durationInMonthsTerm,
            },
            cycleZone,
          )
        : null,
    [cycleZone, plan, shownStartIso, sessionsPerWeekTerm, durationInMonthsTerm],
  );

  // The elapsed-start check must not wait on feasibility, so it falls back to
  // the viewer zone until the expert's zone arrives.
  const stalenessZone = cycleZone ?? viewer.zone;
  const cycleEnd = useMemo(
    () =>
      plan && startIso
        ? firstCycleWindow(
            {
              sessionsPerWeek: sessionsPerWeekTerm,
              durationInMonths: durationInMonthsTerm,
            },
            new Date(startIso),
            stalenessZone,
          ).end
        : null,
    [plan, startIso, sessionsPerWeekTerm, durationInMonthsTerm, stalenessZone],
  );

  // Periodic staleness check: warn once the first cycle has elapsed, and drop
  // that warning (only that one) when a later zone moves the end ahead again.
  useEffect(() => {
    if (!cycleEnd) return;
    const checkStaleness = () => {
      if (cycleEnd.getTime() < Date.now()) setStaleError(START_PASSED);
      else setStaleError((error) => (error === START_PASSED ? null : error));
    };
    checkStaleness();
    const intervalId = setInterval(checkStaleness, 60_000);
    return () => clearInterval(intervalId);
  }, [cycleEnd]);

  const preflight = useCallback(() => {
    if (!effectiveSearchParams) {
      throw new Error("Invalid mentorship parameters");
    }
    if (!planData?.data?.id) throw new Error("Mentorship plan not found");
    if (!effectiveSearchParams.schedulingPeriodStartsAt) {
      throw new Error("A start date is required for mentorships");
    }
    // The first cycle the buyer was shown must not have fully elapsed.
    if (cycleEnd && cycleEnd.getTime() < Date.now()) {
      throw new Error(START_PASSED);
    }
  }, [effectiveSearchParams, planData, cycleEnd]);

  // No item until the plan has loaded: the shell's reads about it need its id.
  const loadedPlanId = plan?.id;
  const checkoutPlanFields = useMemo(
    () =>
      effectiveSearchParams?.schedulingPeriodStartsAt && loadedPlanId
        ? {
            appointmentType: "MENTORSHIP" as const,
            planId: loadedPlanId,
            schedulingPeriodStartsAt:
              effectiveSearchParams.schedulingPeriodStartsAt,
            renewsMentorshipId: effectiveSearchParams.renewsMentorshipId,
          }
        : null,
    [effectiveSearchParams, loadedPlanId],
  );

  const sessionsPerWeek = plan?.sessionsPerWeek || 1;
  const durationInMonths = plan?.durationInMonths || 1;
  const sessionDurationInHours = plan?.sessionDurationInHours || 1;
  const computedSessions = sessionsPerWeek * durationInMonths * 4;
  const totalSessions = plan?.totalSessions || computedSessions;

  return {
    appointmentType: "MENTORSHIP",
    isLoading: checkoutPlanQuery.isPending,
    error: staleError ?? loadErrorMessage(checkoutPlanQuery.error),
    missingMessage: null,
    expertProfileId: expertDetails?.id,
    header: {
      user: expertDetails?.user,
      headline: expertDetails?.headline || "Expert",
      typeLabel: "Mentorship",
      title: plan?.title || "Monthly Plan",
    },
    back: expertDetails?.id
      ? {
          href: `/explore/experts/${expertDetails.id}`,
          label: `Back to ${expertDetails.user?.name?.split(" ")[0] ?? "the expert"}’s page`,
        }
      : undefined,
    detailsTitle: "Mentorship details",
    detailsBanner:
      isRenewal ||
      feasibility?.notice ||
      feasibility?.fullyBooked ||
      feasibility?.alreadyHeld ||
      firstWeekBlocked ? (
        <div className="space-y-2">
          {effectiveSearchParams?.renewsMentorshipId && (
            <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground">
              Renewing your existing mentorship — your new period will start
              immediately after your current mentorship ends
            </div>
          )}
          {feasibility?.fullyBooked ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-foreground"
            >
              {PLAN_CLIENTS_FULL_MESSAGE}
            </div>
          ) : feasibility?.alreadyHeld || firstWeekBlocked ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-foreground"
            >
              {feasibility?.alreadyHeld ?? NOT_PLACEABLE_MESSAGE}
            </div>
          ) : (
            feasibility?.notice && (
              <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                {feasibility.notice}
              </div>
            )
          )}
        </div>
      ) : null,
    detailRows: (
      <>
        {/* Start + first cycle: the buyer picked a start; the expert
            schedules one cycle at a time from it. */}
        {shownStartIso !== null && (
          <>
            <CheckoutWhen
              label="Starts"
              value={
                firstCycle?.starts ??
                formatInViewerZone(shownStartIso, viewer.zone, DATE_PATTERN)
              }
              // A renewal starts when the current period ends.
              change={
                expertDetails?.id && !isRenewal
                  ? {
                      label: "Choose another start date",
                      href: chooseAnotherTimeHref(expertDetails.id, planId),
                    }
                  : null
              }
            />
            {firstCycle && (
              <CheckoutDetailRow label="First cycle">
                {firstCycle.cycle} · {sessionsPerWeek} session
                {sessionsPerWeek === 1 ? "" : "s"} per cycle ·{" "}
                {plan?.totalSessions ?? "—"} in the plan
              </CheckoutDetailRow>
            )}
          </>
        )}
        <CheckoutDetailRow label="Duration">
          {planDurationText(plan ?? {})}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Sessions per week">
          {sessionsPerWeek} {sessionsPerWeek === 1 ? "session" : "sessions"}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Session length">
          {hoursText(sessionDurationInHours)}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Total sessions">
          {totalSessions} sessions
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Total hours">
          {hoursText(planTotalHours({ totalSessions, sessionDurationInHours }))}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Email support">
          {PLAN_EMAIL_SUPPORT_LABEL[plan?.emailSupport ?? "GENERAL"]}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Language">
          {plan?.language || "English"}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Level">
          {planLevelLabel(plan?.level ?? "BEGINNER")}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Prerequisites">
          {plan?.prerequisites || "None"}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Material provided">
          {plan?.materialProvided || "None"}
        </CheckoutDetailRow>
      </>
    ),
    groupDisclosure: false,
    basePricePaise: plan?.pricePaise || 0,
    pricingTitle: "Mentorship pricing",
    feeLabel: planPriceLabel(plan ?? {}),
    // Sessions, hours and email support are rows above, so only what the expert wrote.
    includes: planIncludes(plan?.whatsIncluded, []),
    renderFooter: (ctx) => (
      <>
        {/* Plans are paid at purchase; the 48 h promise. */}
        {ctx.taxContext.taxContextStatus === "loaded" && (
          <p className="text-xs text-muted-foreground">
            You pay {ctx.formatPrice(ctx.pricing.total)} now ·{" "}
            {expertDetails?.user?.name ?? "Your expert"} schedules your first
            week within 48 hours or you&apos;re refunded in full.
          </p>
        )}
        <CheckoutTotalNotes
          totalPaise={ctx.pricing.total}
          organizationId={ctx.selectedOrganizationId}
          taxContextStatus={ctx.taxContext.taxContextStatus}
        />
        {/* The notice ladder at purchase: the 48 h promise above is about the
            expert not scheduling; this is about the buyer changing their mind. */}
        <CancellationPolicyNote
          eventKind="individual"
          funding={ctx.purchaseFunding}
          viewerZone={viewer}
          className="border-t border-border pt-4"
        />
      </>
    ),
    checkoutPlanFields,
    // The server's per-viewer answer: an existing client is never fully booked.
    soldOut: mentorshipCheckoutBlocked(feasibility, {
      renewal: unjudgedRenewal,
    }),
    soldOutLabel: mentorshipCheckoutBlockedLabel(feasibility),
    mockFlow: {
      kind: "direct",
      successTitle: "✅ Mentorship Activated Successfully!",
      confirmation: confirmationText,
    },
    preflight,
  };
}
