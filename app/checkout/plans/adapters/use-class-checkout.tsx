"use client";

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { CancellationPolicyNote } from "@/components/booking/CancellationPolicyNote";
import { deriveBatchCards } from "@/lib/booking/batch-cards";
import { sessionsBoughtLabel } from "@/lib/booking/class-enrolment";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import { SEAT_GATEWAY_TIMEOUT_MS } from "@/lib/payments/constants";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatForViewer } from "@/lib/time/viewer-zone";
import { searchParamsSchema, type SearchParams } from "@/schemas/checkout";

import type {
  Appointment,
  AppointmentOccurrence,
  Class as PrismaClass,
  ClassContent,
  ClassPlan,
  ExpertProfile,
  ExpertiseDomain,
  ExpertiseSubDomain,
  ExpertiseTag as PrismaTag,
  Topic as PrismaTopic,
  User,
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
import type { CheckoutApiError } from "../utils";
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
export type CheckoutClassPlanData = Omit<ClassPlan, "pricePaise"> & {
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
  // One wrapper per batch; `_count` is the seats taken, host excluded.
  classes: (PrismaClass & {
    appointment:
      | (Appointment & {
          occurrences: AppointmentOccurrence[];
          _count: { participants: number };
        })
      | null;
  })[];
  topics: PrismaTopic[];
  classContents: ClassContent[];
  type: "class";
  imageUrl: string;
};

type PlanResponse = {
  data: CheckoutClassPlanData;
};

const mockErrorCopy = eventMockErrorCopy({
  noun: "class",
  doneTitle: "Unable to Complete Enrollment",
  linkErrorTitle: "Enrollment Link Error",
  action: "Enroll Now",
  incompleteNoun: "enrollment",
});

/** The "Includes" lines: what the host listed, then facts the plan's own fields state. */
export function classIncludes(
  plan:
    | Pick<
        CheckoutClassPlanData,
        | "whatsIncluded"
        | "sessionDurationInHours"
        | "materialProvided"
        | "recordingEnabled"
      >
    | null
    | undefined,
  sessionCount: number,
  sessionsPerWeek: number,
  /** The sessions this seat is sold; fewer than the class's for a late joiner. */
  soldCount = sessionCount,
): string[] {
  const hours = soldCount * (plan?.sessionDurationInHours ?? 1);
  return planIncludes(plan?.whatsIncluded, [
    soldCount < sessionCount
      ? `${soldCount} of the class's ${sessionCount} sessions (${hoursText(hours)})`
      : `${sessionCount} total sessions (${hoursText(hours)})`,
    `${sessionsPerWeek} sessions per week`,
    plan?.materialProvided && "Course materials",
    plan?.recordingEnabled && "Session recordings",
  ]);
}

export function useClassCheckout(
  planId: string,
  searchParams: CheckoutSearchParams,
): CheckoutPlanAdapter {
  const [staleError, setStaleError] = useState<string | null>(null);
  // Set once checkout refused because the sessions on sale are not the ones shown.
  const [sessionsChanged, setSessionsChanged] = useState(false);
  // One zone for the whole page: the batch derivation, the late-join price and
  // the session times must all resolve in the viewer's own saved zone.
  const viewer = useViewerZone();

  const validatedSearchParams = useMemo((): SearchParams | null => {
    const result = searchParamsSchema.safeParse(searchParams);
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
    // Every read is a new object, so the sessions on offer below are derived
    // again at that read's time even when the plan itself did not change.
    structuralSharing: false,
    queryFn: () =>
      fetchCheckoutPlan<PlanResponse>(`/api/plans/classes/${planId}`),
  });
  const planData = checkoutPlanQuery.data ?? null;
  const planDetails = planData?.data;
  const expertDetails = planDetails?.expertProfile;
  const userDetails = expertDetails?.user;

  useReportPlanLoadError(checkoutPlanQuery.error);

  // The batch named by ?eventId= (never silently another one), else the first
  // joinable batch; its card carries the late-join price.
  const eventId = validatedSearchParams?.eventId;
  const picked = useMemo(() => {
    const plan = planData?.data;
    if (!plan) return null;
    const cards = deriveBatchCards(plan, plan.classes, new Date(), {
      timeZone: viewer.zone,
    });
    return (
      (eventId
        ? cards.find((c) => c.classId === eventId)
        : cards.find((c) => c.canEnrol)) ?? null
    );
  }, [planData, eventId, viewer.zone]);
  // The seat is sold exactly the session numbers the details and the price show.
  const seatFields = useMemo(
    () =>
      picked?.enrolment.state === "open" && planDetails
        ? {
            appointmentType: "CLASS" as const,
            planId: planDetails.id,
            eventId: picked.classId,
            classSessionsShown: picked.enrolment.soldOrdinals,
          }
        : null,
    [picked, planDetails],
  );
  const ownSeat = useOwnSeatOrder(seatFields, !!seatFields && !!picked?.isFull);
  const { held: seatIsOwn } = ownSeat;
  const batch = picked?.canEnrol || seatIsOwn ? picked : null;
  const availableClassId = batch?.classId ?? null;
  const batchPricePaise =
    batch?.enrolment.state === "open"
      ? batch.enrolment.basePaise
      : planDetails?.pricePaise || 0;

  // Periodic staleness check: all batches closed, or this one no longer open.
  useEffect(() => {
    if (!planData?.data?.classes) return;
    const checkStaleness = () => {
      if (seatIsOwn) return;
      const hasAvailable = deriveBatchCards(
        planData.data,
        planData.data.classes,
        new Date(),
        { timeZone: viewer.zone },
      ).some((c) => c.canEnrol);
      if (!hasAvailable) {
        setStaleError(
          "No batch of this class is open for enrolment. Batches may be full, closed to late joiners, cancelled, or completed.",
        );
      } else if (!batch) {
        setStaleError(
          "This batch is no longer open for enrolment. Please go back and choose another batch.",
        );
      }
    };
    checkStaleness();
    const intervalId = setInterval(checkStaleness, 60_000);
    return () => clearInterval(intervalId);
  }, [planData, batch, seatIsOwn, viewer.zone]);

  // The batch the checkout books; a late joiner's first session is the next one.
  const nextClassSession = planDetails?.classes
    ?.find((c) => c.id === availableClassId)
    ?.appointment?.occurrences?.filter(
      (o) =>
        !o.deletedAt &&
        o.completionStatus === "SCHEDULED" &&
        new Date(o.startsAt).getTime() > Date.now(),
    )
    .sort((a, b) => +new Date(a.startsAt) - +new Date(b.startsAt))[0];

  const preflight = useCallback(() => {
    if (!validatedSearchParams) throw new Error("Invalid class parameters");
    if (!planData?.data?.id) throw new Error("Class plan not found");
    if (!availableClassId) {
      throw new Error(
        "No available class sessions. All sessions may be full, cancelled, or completed.",
      );
    }
  }, [validatedSearchParams, planData, availableClassId]);

  const checkoutPlanFields = batch ? seatFields : null;

  const { clashes, readAgain } = useBuyerClashes(checkoutPlanFields);
  const hasOtherBatch =
    !!planDetails &&
    deriveBatchCards(planDetails, planDetails.classes, new Date(), {
      timeZone: viewer.zone,
    }).some((c) => c.canEnrol && c.classId !== availableClassId);

  // Checkout sold nothing because the sessions on sale moved: read the offer
  // again now. The shell still shows the refusal's own sentence.
  const { refetch: readOfferAgain } = checkoutPlanQuery;
  const onCheckoutRefusal = useCallback(
    (errorData: CheckoutApiError) => {
      if (errorData.code === "CLASS_PRICE_CHANGED") {
        setSessionsChanged(true);
        void readOfferAgain();
      }
      readAgain();
      return false;
    },
    [readOfferAgain, readAgain],
  );

  const complete = planData && planDetails && expertDetails && userDetails;
  const totalSessions = planDetails?.totalSessions;
  const sessionsPerWeek = planDetails?.sessionsPerWeek || 2;
  const durationInMonths = planDetails?.durationInMonths || 1;
  const sessionCount = totalSessions || sessionsPerWeek * durationInMonths * 4;

  return {
    appointmentType: "CLASS",
    isLoading: checkoutPlanQuery.isPending || ownSeat.isLoading,
    error: staleError ?? loadErrorMessage(checkoutPlanQuery.error),
    missingMessage: complete
      ? null
      : "Essential class data is missing. Please try again later.",
    expertProfileId: expertDetails?.id,
    header: {
      user: userDetails,
      headline:
        expertDetails?.headline || expertDetails?.domain?.name || "Expert",
      typeLabel: "Class",
      title: planDetails?.title || "Online Class",
    },
    back: {
      href: `/explore/programs/plans/classes/${planId}`,
      label: "Back to the class",
    },
    detailsTitle: "Class details",
    detailsBanner: sessionsChanged ? (
      <div
        role="alert"
        className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
      >
        The sessions on offer changed. Check the sessions and the price, then
        confirm again. You have not been charged.
      </div>
    ) : undefined,
    detailRows: (
      <>
        {nextClassSession && (
          <CheckoutWhen
            label="Your first session"
            value={formatForViewer(
              nextClassSession.startsAt,
              viewer,
              "EEEE, d MMMM yyyy",
            )}
            detail={timeRange(
              new Date(nextClassSession.startsAt),
              new Date(nextClassSession.endsAt),
              viewer.zone,
              { named: true },
            )}
            // The busy notice carries the same link when it shows.
            change={
              hasOtherBatch && clashes.length === 0
                ? {
                    label: "See other batches",
                    href: `/explore/programs/plans/classes/${planId}`,
                  }
                : null
            }
          />
        )}
        {batch && (
          <CheckoutDetailRow label="Batch">{batch.label}</CheckoutDetailRow>
        )}
        {batch?.enrolment.state === "open" && batch.enrolment.isLateJoin && (
          <CheckoutDetailRow label="You are buying">
            {sessionsBoughtLabel(
              batch.enrolment.soldOrdinals,
              batch.enrolment.N,
            )}
          </CheckoutDetailRow>
        )}
        {nextClassSession && (
          <>
            <BuyerBusyNotice
              clashes={clashes}
              zone={viewer.zone}
              many
              another={
                hasOtherBatch
                  ? {
                      label: "See other batches",
                      href: `/explore/programs/plans/classes/${planId}`,
                    }
                  : null
              }
            />
          </>
        )}
        <CheckoutDetailRow label="Class length">
          {planDetails?.durationInMonths} month
          {planDetails?.durationInMonths !== 1 ? "s" : ""} (
          {totalSessions || (planDetails?.durationInMonths ?? 0) * 4} sessions)
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Sessions per week">
          {sessionsPerWeek}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Largest group">
          {batch?.seats ?? planDetails?.maxParticipants}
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
    basePricePaise: batchPricePaise,
    pricingTitle: "Class pricing",
    feeLabel: "Enrollment fee",
    holdNote: `We hold your place while you pay, for up to ${SEAT_GATEWAY_TIMEOUT_MS / 60_000} minutes.`,
    includes: classIncludes(
      planDetails,
      sessionCount,
      sessionsPerWeek,
      batch?.enrolment.state === "open"
        ? batch.enrolment.soldOrdinals.length
        : sessionCount,
    ),
    renderFooter: (ctx) => (
      <>
        {/* The class leave ladder and the rail the money returns on. */}
        <CancellationPolicyNote
          eventKind="class"
          eventStartsAt={nextClassSession?.startsAt}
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
    soldOut: false,
    beforePay: ownSeat.startPaying,
    onCheckoutRefusal,
    mockFlow: { kind: "unified", type: "CLASS" },
    preflight,
    describeMockError: mockErrorCopy,
  };
}
