"use client";

import { useQuery } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";

import { isSlotStillOffered } from "@/app/explore/experts/[expertId]/hooks/useAvailabilityWindow";
import {
  chooseAnotherTimeHref,
  useChooseAnotherTime,
} from "@/app/explore/experts/[expertId]/hooks/useChooseAnotherTime";
import { CancellationPolicyNote } from "@/components/booking/CancellationPolicyNote";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { planLevelLabel } from "@/lib/labels/plan-labels";
import {
  ErrorTypes,
  isTerminalSlotRefusal,
} from "@/lib/errors/classification/payment-error-classification";
import {
  getErrorToast,
  SLOT_NO_LONGER_OFFERED_MESSAGE,
} from "@/lib/errors/mapping/payment-error-toast-map";
import { Refusal } from "@/lib/errors/refusal";
import {
  DIRECT_CHECKOUT_HOLD_MS,
  MINIMUM_BOOKING_LEAD_TIME_MINUTES,
  MINIMUM_BOOKING_LEAD_TIME_MS,
} from "@/lib/payments/constants";
import { payPagePath } from "@/lib/payments/pay-link-href";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import {
  consultationSearchParamsSchema,
  createCheckoutData,
  type ConsultationSearchParams,
} from "@/schemas/checkout";

import type { ExpertProfile, ConsultationPlan } from "@prisma/client";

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
import { CheckoutTotalNotes } from "../components/CheckoutTotals";
import { readOwnOpenOrder } from "../useOwnOpenOrderCredits";
import { reportPaymentsError, type CheckoutApiError } from "../utils";
import {
  loadErrorMessage,
  planIncludes,
  planLoadError,
  searchParamsKey,
} from "./shared";
import { timeRange } from "@/lib/time/time-range";

// pricePaise arrives as number: extended client + JSON serialization
type ConsultationPlanWithExpert = Omit<ConsultationPlan, "pricePaise"> & {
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

type ConsultationResponse = {
  data: ConsultationPlanWithExpert;
};

const SLOT_TOO_SOON_ON_LOAD =
  "The time you picked has passed or starts too soon to book. Pick another time on the expert's calendar.";
const SLOT_PASSED =
  "The time you picked has passed. Pick another time on the expert's calendar.";

const TIME_NOT_PICKED = () =>
  new Refusal({
    code: "TIME_NOT_PICKED",
    httpStatus: 422,
    userMessage:
      "Pick a time on the expert's profile — under the plan you want — before checking out.",
  });

// Lifted out of the checkout handler to keep its cognitive complexity down: it
// reads which of the three gatewayless confirmations happened.
function gatewaylessConfirmationText(data: {
  isZeroAmountPayment?: boolean;
  isMockPayment?: boolean;
}): string {
  if (data.isZeroAmountPayment) {
    return "Nothing to pay. Your consultation has been confirmed.";
  }
  if (data.isMockPayment) {
    return "Mock payment processed. Your consultation has been confirmed. Check your dashboard for details.";
  }
  return "Your consultation has been confirmed. Check your dashboard for details.";
}

// localStorage, so a second tab sees the buyer's own hold too; it can throw in privacy modes, and a
// lost marker only re-runs the advisory slot check. The marker holds the hold's expiry.
function holdMarkerLive(key: string): boolean {
  try {
    return Number(globalThis.localStorage?.getItem(key)) > Date.now();
  } catch {
    return false;
  }
}

function writeHoldMarker(key: string): void {
  try {
    globalThis.localStorage?.setItem(
      key,
      String(Date.now() + DIRECT_CHECKOUT_HOLD_MS),
    );
  } catch {
    // Advisory only: checkout's own recheck still arbitrates the slot.
  }
}

/** A programme-licence payer is told coverage is verified at checkout. */
function LicenseCoverageNote({
  organizationId,
}: Readonly<{ organizationId: string | null }>) {
  const { data: session } = useSession();
  const fundingSource = useMemo(() => {
    if (!organizationId) return null;
    const memberships = session?.user?.organizationMemberships ?? [];
    return (
      memberships.find((m) => m.organizationId === organizationId)
        ?.fundingSource ?? null
    );
  }, [organizationId, session?.user?.organizationMemberships]);
  if (fundingSource !== "LICENSE") return null;
  return (
    <p className="text-xs text-emerald-600">
      Programme license coverage (if entitled) is verified and applied at
      checkout
    </p>
  );
}

export function useConsultationCheckout(
  planId: string,
  searchParams: CheckoutSearchParams,
): CheckoutPlanAdapter {
  const { toast } = useToast();
  const viewer = useViewerZone();
  const [slotPassedError, setSlotPassedError] = useState<string | null>(null);

  const validatedSearchParams = useMemo((): ConsultationSearchParams | null => {
    const result = consultationSearchParamsSchema.safeParse(searchParams);
    return result.success ? result.data : null;
  }, [searchParams]);
  const searchParamsString = useMemo(
    () => searchParamsKey(searchParams),
    [searchParams],
  );

  // ONE cached read for the mount fetches: the plan plus the (display-only) slot detail.
  const checkoutPlanQuery = useQuery({
    queryKey: ["checkout-plan", planId, searchParamsString],
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<{
      plan: ConsultationResponse;
      slot: Record<string, unknown> | null;
      slotFailed: boolean;
      slotTooSoon: boolean;
    }> => {
      if (!validatedSearchParams) throw TIME_NOT_PICKED();

      // A time that has passed or starts too soon still loads the plan, so the
      // page can send the buyer back to that plan's grid.
      const slotTooSoon =
        new Date(validatedSearchParams.startsAt).getTime() <
        Date.now() + MINIMUM_BOOKING_LEAD_TIME_MS;

      const { availabilityWindowWeeklyId, availabilityWindowCustomId } =
        searchParams;
      let slotUrl: string | null = null;
      if (!slotTooSoon && availabilityWindowWeeklyId) {
        slotUrl = `/api/scheduling/availability/weekly/${availabilityWindowWeeklyId}`;
      } else if (!slotTooSoon && availabilityWindowCustomId) {
        slotUrl = `/api/scheduling/availability/custom/${availabilityWindowCustomId}`;
      }

      const [planRes, slotRes] = await Promise.all([
        fetch(`/api/plans/consultations/${planId}`),
        // A slot failure stays non-blocking: only a fetch-level throw marks
        // slotFailed; a non-OK answer just leaves the slot empty.
        slotUrl ? fetch(slotUrl).catch(() => null) : Promise.resolve(null),
      ]);

      if (!planRes.ok) {
        throw planLoadError(planRes.status);
      }
      const data = await planRes.json();
      if (!data.data.expertProfile?.user) {
        throw new Error("Expert details not found");
      }

      let slot: Record<string, unknown> | null = null;
      let slotFailed = false;
      if (slotRes) {
        try {
          if (slotRes.ok) {
            const slotJson = await slotRes.json();
            slot = slotJson.data;
          }
        } catch {
          slotFailed = true;
        }
      } else if (slotUrl) {
        slotFailed = true;
      }
      return { plan: data, slot, slotFailed, slotTooSoon };
    },
  });
  const eventData = checkoutPlanQuery.data?.plan ?? null;
  const expertDetails = eventData?.data.expertProfile;
  const userDetails = expertDetails?.user;
  const expertProfileId = eventData?.data?.expertProfile?.id;
  // Undefined until the plan loads; the live checks below run only for a bookable time.
  const slotTooSoon = checkoutPlanQuery.data?.slotTooSoon;

  useEffect(() => {
    if (checkoutPlanQuery.error) {
      reportPaymentsError(checkoutPlanQuery.error);
      console.error(
        "[Checkout] Error fetching event data:",
        checkoutPlanQuery.error,
      );
    }
  }, [checkoutPlanQuery.error]);

  // Slot-detail failure stays a non-blocking warning toast.
  useEffect(() => {
    if (checkoutPlanQuery.data?.slotFailed) {
      toast({
        title: "Warning",
        description:
          "Could not load slot details. You may still proceed with checkout.",
        variant: "default",
      });
    }
  }, [checkoutPlanQuery.data?.slotFailed, toast]);

  const checkoutPlanFields = useMemo(
    () =>
      validatedSearchParams
        ? {
            appointmentType: "CONSULTATION" as const,
            planId,
            startsAt: validatedSearchParams.startsAt,
            endsAt: validatedSearchParams.endsAt,
            availabilityWindowWeeklyId:
              validatedSearchParams.availabilityWindowWeeklyId,
            availabilityWindowCustomId:
              validatedSearchParams.availabilityWindowCustomId,
            notes: validatedSearchParams.notes,
          }
        : null,
    [validatedSearchParams, planId],
  );

  const { clashes, readAgain } = useBuyerClashes(checkoutPlanFields);
  // Over a class or webinar seat of theirs the buyer may still book, once they say so.
  const onlySeats =
    clashes.length > 0 && clashes.every(({ own }) => own.isSeat);
  const [seatClashAccepted, setSeatClashAccepted] = useState(false);
  const fieldsToSend = useMemo(
    () =>
      checkoutPlanFields && onlySeats && seatClashAccepted
        ? { ...checkoutPlanFields, acceptSeatClash: true }
        : checkoutPlanFields,
    [checkoutPlanFields, onlySeats, seatClashAccepted],
  );
  const chooseAnotherTime = useChooseAnotherTime(
    expertProfileId,
    planId,
    validatedSearchParams?.startsAt,
  );
  // A time that can never be bought as picked (taken, too soon, off the grid) sends the
  // buyer back to the plan's refreshed grid; contention and payment failures toast in place.
  const onCheckoutRefusal = useCallback(
    (errorData: CheckoutApiError) => {
      if (!isTerminalSlotRefusal(errorData.code)) {
        readAgain();
        return false;
      }
      chooseAnotherTime(
        getErrorToast(
          errorData.errorType ?? ErrorTypes.AVAILABILITY,
          errorData.error,
          errorData.code,
        ),
      );
      return true;
    },
    [chooseAnotherTime, readAgain],
  );

  // The checkout page can be reached from a stale grid, so it re-asks the grid once before Pay.
  // The buyer's own open hold on this window reads as taken there, so any tab of a browser that
  // already started payment skips it until that hold lapses, leaving it to checkout's resume path;
  // any other browser asks whose hold it is and goes to the buyer's own open payment.
  const holdMarkerKey = `checkout-hold:${planId}:${validatedSearchParams?.startsAt ?? ""}`;
  const slotOfferedQuery = useQuery({
    queryKey: [
      "checkout-slot-offered",
      expertProfileId,
      validatedSearchParams?.startsAt,
      validatedSearchParams?.endsAt,
    ],
    enabled:
      !!expertProfileId && !!validatedSearchParams && slotTooSoon === false,
    // Re-asked on every mount, never answered from an earlier visit's cache.
    gcTime: 0,
    refetchOnMount: "always",
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const free = { offered: true, ownPaymentId: null };
      if (
        holdMarkerLive(holdMarkerKey) ||
        !expertProfileId ||
        !checkoutPlanFields
      ) {
        return free;
      }
      const { startsAt, endsAt } = checkoutPlanFields;
      if (
        await isSlotStillOffered(
          expertProfileId,
          new Date(startsAt),
          new Date(endsAt),
        )
      ) {
        return free;
      }
      const own = await readOwnOpenOrder(
        createCheckoutData({
          ...checkoutPlanFields,
          paymentGateway: "RAZORPAY",
        }),
      ).catch(() => null);
      return { offered: false, ownPaymentId: own?.paymentId ?? null };
    },
  });
  const slotNoLongerOffered = slotOfferedQuery.data?.offered === false;
  const ownPaymentId = slotOfferedQuery.data?.ownPaymentId;
  const router = useRouter();
  useEffect(() => {
    if (!slotNoLongerOffered) return;
    if (ownPaymentId) {
      toast({
        title: "You're already holding this time",
        description: "Finish this payment to keep it.",
      });
      router.replace(payPagePath(ownPaymentId));
      return;
    }
    chooseAnotherTime({ title: SLOT_NO_LONGER_OFFERED_MESSAGE });
  }, [slotNoLongerOffered, ownPaymentId, chooseAnotherTime, router, toast]);

  // Periodic staleness check: warn the buyer if their slot is about to expire.
  useEffect(() => {
    if (!validatedSearchParams || slotTooSoon !== false) return;
    // Once per crossing, not once per minute: a repeating destructive toast
    // buried the payment form at the moment the buyer was told to hurry.
    let warned = false;
    const checkStaleness = () => {
      const minutesUntilSlot =
        (new Date(validatedSearchParams.startsAt).getTime() - Date.now()) /
        (60 * 1000);
      if (minutesUntilSlot <= 0) {
        setSlotPassedError(SLOT_PASSED);
      } else if (
        minutesUntilSlot <= MINIMUM_BOOKING_LEAD_TIME_MINUTES &&
        !warned
      ) {
        warned = true;
        toast({
          title: "Slot starting soon",
          description: `Your selected slot starts in ${Math.ceil(minutesUntilSlot)} minute${Math.ceil(minutesUntilSlot) === 1 ? "" : "s"}. Please complete checkout quickly or select a later slot.`,
          variant: "destructive",
        });
      }
    };
    checkStaleness();
    const intervalId = setInterval(checkStaleness, 60_000);
    return () => clearInterval(intervalId);
  }, [validatedSearchParams, slotTooSoon, toast]);

  const preflight = useCallback(() => {
    if (!validatedSearchParams) throw TIME_NOT_PICKED();
  }, [validatedSearchParams]);

  const beforePay = useCallback(() => {
    if (onlySeats && !seatClashAccepted) {
      toast({
        title: "Confirm the overlap first",
        description:
          "You have a seat in a class or webinar at this time. Tick the box beside the time to book this session as well.",
        variant: "destructive",
      });
      return false;
    }
    writeHoldMarker(holdMarkerKey);
    return true;
  }, [holdMarkerKey, onlySeats, seatClashAccepted, toast]);

  const slotGoneMessage =
    slotPassedError ?? (slotTooSoon ? SLOT_TOO_SOON_ON_LOAD : null);

  return {
    appointmentType: "CONSULTATION",
    isLoading: checkoutPlanQuery.isPending,
    error: slotGoneMessage ?? loadErrorMessage(checkoutPlanQuery.error),
    errorRecovery:
      slotGoneMessage && expertProfileId
        ? {
            title: "This time can't be booked",
            label: "Choose another time",
            href: chooseAnotherTimeHref(
              expertProfileId,
              planId,
              validatedSearchParams?.startsAt,
            ),
          }
        : null,
    missingMessage: null,
    expertProfileId,
    header: {
      user: userDetails,
      headline: expertDetails?.headline || "Expert",
      typeLabel: "Consultation",
      title: eventData?.data?.title || "One-on-One Session",
    },
    back: expertProfileId
      ? {
          href: `/explore/experts/${expertProfileId}`,
          label: `Back to ${userDetails?.name?.split(" ")[0] ?? "the expert"}’s page`,
        }
      : undefined,
    detailsTitle: "Consultation details",
    detailRows: (
      <>
        <CheckoutWhen
          label="Date and time"
          value={
            validatedSearchParams
              ? formatInViewerZone(
                  validatedSearchParams.startsAt,
                  viewer.zone,
                  "EEEE, d MMMM yyyy",
                )
              : "—"
          }
          detail={
            validatedSearchParams
              ? timeRange(
                  new Date(validatedSearchParams.startsAt),
                  new Date(validatedSearchParams.endsAt),
                  viewer.zone,
                  { named: true },
                )
              : null
          }
          // The busy notice carries the same link when it shows.
          change={
            expertProfileId && clashes.length === 0
              ? {
                  label: "Choose another time",
                  href: chooseAnotherTimeHref(
                    expertProfileId,
                    planId,
                    validatedSearchParams?.startsAt,
                  ),
                }
              : null
          }
        />
        <BuyerBusyNotice
          clashes={clashes}
          zone={viewer.zone}
          confirm={
            onlySeats
              ? { checked: seatClashAccepted, onChange: setSeatClashAccepted }
              : null
          }
          another={
            expertProfileId
              ? {
                  label: "Choose another time",
                  href: chooseAnotherTimeHref(
                    expertProfileId,
                    planId,
                    validatedSearchParams?.startsAt,
                  ),
                }
              : null
          }
        />
        <CheckoutDetailRow label="Duration">
          {hoursText(eventData?.data?.durationInHours || 1)}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Language">
          {eventData?.data?.language || "English"}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Level">
          {planLevelLabel(eventData?.data?.level)}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Prerequisites">
          {eventData?.data?.prerequisites || "None"}
        </CheckoutDetailRow>
        <CheckoutDetailRow label="Material provided">
          {eventData?.data?.materialProvided || "None"}
        </CheckoutDetailRow>
      </>
    ),
    groupDisclosure: false,
    basePricePaise: eventData?.data?.pricePaise || 0,
    pricingTitle: "Consultation pricing",
    feeLabel: "Session fee",
    holdNote: `We hold this time for ${DIRECT_CHECKOUT_HOLD_MS / 60_000} minutes once you press Pay.`,
    includes: planIncludes(eventData?.data?.whatsIncluded, [
      eventData?.data?.recordingEnabled && "Session recording",
    ]),
    renderFooter: (ctx) => (
      <>
        <CheckoutTotalNotes
          totalPaise={ctx.pricing.total}
          organizationId={ctx.selectedOrganizationId}
          taxContextStatus={ctx.taxContext.taxContextStatus}
        />
        <LicenseCoverageNote organizationId={ctx.selectedOrganizationId} />
        {/* The notice ladder, in the buyer's own terms, at the one moment they
            can still act on it. With a chosen slot the note says what
            cancelling this booking returns. */}
        <CancellationPolicyNote
          eventKind="individual"
          eventStartsAt={validatedSearchParams?.startsAt ?? null}
          funding={ctx.purchaseFunding}
          viewerZone={viewer}
          className="border-t border-border pt-4"
        />
      </>
    ),
    checkoutPlanFields: fieldsToSend,
    soldOut: false,
    beforePay,
    onCheckoutRefusal,
    paymentErrorsAsRefusals: true,
    mockFlow: {
      kind: "direct",
      successTitle: "✅ Consultation Booked Successfully!",
      confirmation: gatewaylessConfirmationText,
    },
    preflight,
  };
}
