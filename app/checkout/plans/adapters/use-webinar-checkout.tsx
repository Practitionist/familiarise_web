"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CancellationPolicyNote } from "@/components/booking/CancellationPolicyNote";
import { useToast } from "@/hooks/use-toast";
import { liveOccurrencesOf } from "@/lib/appointments/occurrences";
import { eventCapacityFromCount } from "@/lib/events/capacity";
import {
  WEBINAR_STARTED_MESSAGE,
  webinarSaleClosed,
} from "@/lib/booking/webinar-sale";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { SEAT_GATEWAY_TIMEOUT_MS } from "@/lib/payments/constants";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";
import {
  webinarSearchParamsSchema,
  type WebinarSearchParams,
} from "@/schemas/checkout";

import type {
  Appointment,
  AppointmentOccurrence,
  ExpertProfile,
  ExpertiseDomain,
  ExpertiseSubDomain,
  ExpertiseTag as PrismaTag,
  Topic as PrismaTopic,
  User,
  Webinar as PrismaWebinar,
  WebinarPlan,
} from "@prisma/client";

import {
  CheckoutDetailRow,
  CheckoutWhen,
  hoursText,
} from "@/app/checkout/components/CheckoutSplit";
import {
  type CheckoutPlanAdapter,
  type CheckoutSearchParams,
} from "../components/PlanCheckoutShell";
import { BuyerBusyNotice } from "../components/BuyerBusyNotice";
import { useBuyerClashes } from "../useBuyerClashes";
import { useOwnSeatOrder } from "../useOwnSeatOrder";
import { CheckoutTotalNotes } from "../components/CheckoutTotals";
import {
  eventMockErrorCopy,
  loadErrorMessage,
  planIncludes,
  fetchCheckoutPlan,
  useReportPlanLoadError,
  searchParamsKey,
} from "./shared";
import { timeRange } from "@/lib/time/time-range";

// pricePaise arrives as number: extended client + JSON serialization
export type CheckoutWebinarPlanData = Omit<WebinarPlan, "pricePaise"> & {
  pricePaise: number;
  expertProfile:
    | (ExpertProfile & {
        user: User & {
          workExperiences?: Array<{
            company: string;
            companyDomain: string | null;
            isCurrent: boolean;
          }>;
        };
        domain: ExpertiseDomain | null;
        subDomains: ExpertiseSubDomain[];
        tags: PrismaTag[];
      })
    | null;
  webinars: (PrismaWebinar & {
    appointment:
      | (Appointment & {
          occurrences: AppointmentOccurrence[];
          // Seats taken, host excluded: the public payload carries a count and
          // never who holds the seats.
          _count: { participants: number };
        })
      | null;
  })[];
  topics: PrismaTopic[];
  type: "webinar";
  imageUrl: string;
};

type PlanResponse = {
  data: CheckoutWebinarPlanData;
};

/** The "Includes" lines: what the host listed, then facts the plan's own fields state. */
export function webinarIncludes(
  plan:
    | Pick<CheckoutWebinarPlanData, "whatsIncluded" | "recordingEnabled">
    | null
    | undefined,
): string[] {
  return planIncludes(plan?.whatsIncluded, [
    plan?.recordingEnabled && "Recording access",
  ]);
}

/** Seats left moves as others buy: a short stale window, and a re-read on focus. */
export const WEBINAR_SEATS_FRESHNESS = {
  staleTime: 15_000,
  refetchOnWindowFocus: true,
} as const;

function webinarSeats(
  webinar: CheckoutWebinarPlanData["webinars"][number],
  maxParticipants: number,
) {
  return eventCapacityFromCount({
    instance: webinar,
    plan: { maxParticipants },
    taken: webinar.appointment?._count.participants ?? 0,
  });
}

/** The live session on sale; one a new date replaced stays on the run and never sells. */
export const sessionOnSale = (
  webinar: CheckoutWebinarPlanData["webinars"][number] | undefined,
) => liveOccurrencesOf(webinar?.appointment?.occurrences ?? [])[0];

const mockErrorCopy = eventMockErrorCopy({
  noun: "webinar",
  doneTitle: "Unable to Complete Registration",
  linkErrorTitle: "Registration Link Error",
  action: "Register Now",
  incompleteNoun: "registration",
});

export function useWebinarCheckout(
  planId: string,
  searchParams: CheckoutSearchParams,
): CheckoutPlanAdapter {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  // The session line prints in the viewer's own saved zone, labelled when it
  // had to fall back.
  const viewer = useViewerZone();
  const [staleError, setStaleError] = useState<string | null>(null);

  // Validate search params once with Zod: the single source of truth.
  const validatedSearchParams = useMemo((): WebinarSearchParams | null => {
    const result = webinarSearchParamsSchema.safeParse(searchParams);
    return result.success ? result.data : null;
  }, [searchParams]);

  const searchParamsString = useMemo(
    () => searchParamsKey(searchParams),
    [searchParams],
  );
  const checkoutPlanKey = useMemo(
    () => ["checkout-plan", planId, searchParamsString] as const,
    [planId, searchParamsString],
  );

  // ONE cached read for the mount fetch.
  const checkoutPlanQuery = useQuery({
    queryKey: checkoutPlanKey,
    ...WEBINAR_SEATS_FRESHNESS,
    retry: false,
    queryFn: () =>
      fetchCheckoutPlan<PlanResponse>(`/api/plans/webinars/${planId}`),
  });
  const planData = checkoutPlanQuery.data ?? null;
  const planDetails = planData?.data;
  const expertDetails = planDetails?.expertProfile;
  const userDetails = expertDetails?.user;

  useReportPlanLoadError(checkoutPlanQuery.error);

  // The instance being bought, not the plan's first one: ?eventId names it.
  const targetWebinar = validatedSearchParams?.eventId
    ? planDetails?.webinars?.find((w) => w.id === validatedSearchParams.eventId)
    : planDetails?.webinars?.[0];
  const nextSession = sessionOnSale(targetWebinar);
  // Seats, honestly: an instance override can contradict the plan's capacity.
  const capacity =
    targetWebinar && planDetails
      ? webinarSeats(targetWebinar, planDetails.maxParticipants)
      : null;
  const isFull = capacity?.isFull ?? false;
  const checkoutPlanFields = useMemo(
    () =>
      validatedSearchParams && planDetails
        ? {
            appointmentType: "WEBINAR" as const,
            planId: planDetails.id,
            eventId: validatedSearchParams.eventId,
          }
        : null,
    [validatedSearchParams, planDetails],
  );
  const ownSeat = useOwnSeatOrder(checkoutPlanFields, isFull);
  const { startPaying, holdsSeatNow, held: seatIsOwn } = ownSeat;
  const isSoldOut = isFull && !seatIsOwn;

  // Periodic staleness check: detect if the webinar has ended or been cancelled.
  const eventIdParam =
    typeof searchParams.eventId === "string" ? searchParams.eventId : undefined;
  useEffect(() => {
    if (!planData?.data?.webinars) return;
    const checkStaleness = () => {
      const target = eventIdParam
        ? planData.data.webinars.find((w) => w.id === eventIdParam)
        : planData.data.webinars[0];
      if (!target) return;
      if (target.status === "COMPLETED") {
        setStaleError("This webinar has already ended.");
      } else if (target.status === "CANCELLED") {
        setStaleError("This webinar has been cancelled.");
      } else {
        const session = sessionOnSale(target);
        if (session && webinarSaleClosed(session.startsAt)) {
          setStaleError(WEBINAR_STARTED_MESSAGE);
        }
      }
    };
    checkStaleness();
    const intervalId = setInterval(checkStaleness, 60_000);
    return () => clearInterval(intervalId);
  }, [planData, eventIdParam]);

  /**
   * Re-check the seat count against the click, not the last render, so a
   * webinar that filled while this tab sat open never takes a payment into a
   * rejection. `no-store` because the plan endpoint is cached for a minute and
   * that stale count is what is being corrected. A failed check does NOT block
   * the sale: the allocation lock on the server is the authority. A seat the
   * buyer already holds is not someone else's: checkout resumes that order.
   */
  const eventId = validatedSearchParams?.eventId;
  const revalidateSeatsBeforePayment = useCallback(async () => {
    startPaying();
    if (!eventId) return true;
    try {
      const response = await fetch(`/api/plans/webinars/${planId}`, {
        cache: "no-store",
      });
      if (!response.ok) return true;
      const fresh: PlanResponse = await response.json();
      const freshWebinar = fresh.data?.webinars?.find((w) => w.id === eventId);
      if (!fresh.data || !freshWebinar) return true;

      // Refresh the cached plan so isSoldOut re-derives behind this click.
      queryClient.setQueryData(checkoutPlanKey, fresh);

      if (
        webinarSeats(freshWebinar, fresh.data.maxParticipants).isFull &&
        !(await holdsSeatNow())
      ) {
        toast({
          title: "This webinar is now full",
          description:
            "The last seat went while this page was open, so we stopped the payment before you were charged.",
          variant: "destructive",
        });
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }, [
    planId,
    eventId,
    toast,
    queryClient,
    checkoutPlanKey,
    startPaying,
    holdsSeatNow,
  ]);

  const preflight = useCallback(() => {
    if (!validatedSearchParams) throw new Error("Invalid webinar parameters");
    if (!planData?.data?.id) throw new Error("Webinar plan not found");
    const target = planData.data.webinars?.find(
      (w) => w.id === validatedSearchParams.eventId,
    );
    if (!target) throw new Error("Webinar session not found.");
    if (target.status === "COMPLETED") {
      throw new Error("This webinar has already ended.");
    }
    if (target.status === "CANCELLED") {
      throw new Error("This webinar has been cancelled.");
    }
    const session = sessionOnSale(target);
    if (session && webinarSaleClosed(session.startsAt)) {
      throw new Error(WEBINAR_STARTED_MESSAGE);
    }
    // The server holds the real seat gate under the allocation lock; this
    // stops the buyer paying into a rejection.
    if (
      !seatIsOwn &&
      webinarSeats(target, planData.data.maxParticipants).isFull
    ) {
      throw new Error("This webinar is now full.");
    }
  }, [validatedSearchParams, planData, seatIsOwn]);

  const { clashes, readAgain } = useBuyerClashes(checkoutPlanFields);
  const onCheckoutRefusal = useCallback(() => {
    readAgain();
    return false;
  }, [readAgain]);
  const hasOtherDate = planDetails?.webinars?.some((w) => {
    const session = w.id === targetWebinar?.id ? undefined : sessionOnSale(w);
    return (
      w.status === "SCHEDULED" &&
      session &&
      !webinarSaleClosed(session.startsAt)
    );
  });

  const complete = planData && planDetails && expertDetails && userDetails;

  return {
    appointmentType: "WEBINAR",
    isLoading: checkoutPlanQuery.isPending || ownSeat.isLoading,
    error: staleError ?? loadErrorMessage(checkoutPlanQuery.error),
    missingMessage: complete
      ? null
      : "Essential webinar data is missing. Please try again later.",
    expertProfileId: expertDetails?.id,
    header: {
      user: userDetails,
      headline:
        expertDetails?.headline || expertDetails?.domain?.name || "Expert",
      typeLabel: "Webinar",
      title: planDetails?.title || "Online Session",
    },
    back: {
      href: `/explore/programs/plans/webinars/${planId}`,
      label: "Back to the webinar",
    },
    detailsTitle: "Webinar details",
    detailRows: (
      <>
        {nextSession && (
          <>
            <CheckoutWhen
              label="Date and time"
              value={formatForViewer(
                nextSession.startsAt,
                viewer,
                "EEEE, d MMMM yyyy",
              )}
              detail={timeRange(
                new Date(nextSession.startsAt),
                new Date(nextSession.endsAt),
                viewer.zone,
                { named: true },
              )}
              // The busy notice carries the same link when it shows.
              change={
                hasOtherDate && clashes.length === 0
                  ? {
                      label: "See other dates",
                      href: `/explore/programs/plans/webinars/${planId}`,
                    }
                  : null
              }
            />
            <BuyerBusyNotice
              clashes={clashes}
              zone={viewer.zone}
              another={
                hasOtherDate
                  ? {
                      label: "See other dates",
                      href: `/explore/programs/plans/webinars/${planId}`,
                    }
                  : null
              }
            />
          </>
        )}
        <CheckoutDetailRow label="Duration">
          {hoursText(planDetails?.durationInHours || 1)}
        </CheckoutDetailRow>
        <CheckoutDetailRow
          label="Seats left"
          className={isSoldOut ? "font-medium text-red-600" : undefined}
        >
          {capacity
            ? isSoldOut
              ? "Sold out"
              : `${capacity.remaining} of ${capacity.max}`
            : (planDetails?.maxParticipants ?? "—")}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Language">
          {planDetails?.language || "English"}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Level">
          {planLevelLabel(planDetails?.level)}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Prerequisites">
          {planDetails?.prerequisites || "None"}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Material provided">
          {planDetails?.materialProvided || "None"}
        </CheckoutDetailRow>
      </>
    ),
    groupDisclosure: true,
    basePricePaise: planDetails?.pricePaise || 0,
    pricingTitle: "Webinar pricing",
    feeLabel: "Registration fee",
    holdNote: `We hold your place while you pay, for up to ${SEAT_GATEWAY_TIMEOUT_MS / 60_000} minutes.`,
    includes: webinarIncludes(planDetails),
    renderFooter: (ctx) => (
      <>
        {/* The host's free-cancellation window, and where the money returns. */}
        <CancellationPolicyNote
          eventKind="webinar"
          eventWindowHours={planDetails?.refundWindowHours}
          eventStartsAt={nextSession?.startsAt}
          funding={ctx.purchaseFunding}
          viewerZone={viewer}
          className="border-t border-border pt-4"
        />
        <CheckoutTotalNotes
          totalPaise={ctx.pricing.total}
          organizationId={ctx.selectedOrganizationId}
          taxContextStatus={ctx.taxContext.taxContextStatus}
        />
      </>
    ),
    checkoutPlanFields,
    onCheckoutRefusal,
    soldOut: isSoldOut,
    beforePay: revalidateSeatsBeforePayment,
    mockFlow: { kind: "unified", type: "WEBINAR" },
    preflight,
    describeMockError: mockErrorCopy,
  };
}
