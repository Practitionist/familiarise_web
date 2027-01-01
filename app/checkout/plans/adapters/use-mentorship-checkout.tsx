"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { CancellationPolicyNote } from "@/components/booking/CancellationPolicyNote";
import { Checkbox } from "@/components/ui/checkbox";
import {
  PLAN_EMAIL_SUPPORT_LABEL,
  planLevelLabel,
} from "@/lib/labels/plan-labels";
import {
  planDurationText,
  planPriceLabel,
} from "@/lib/offerings/plan-length-copy";
import { usePlanFeasibility } from "@/hooks/use-plan-feasibility";
import { chooseAnotherTimeHref } from "@/app/explore/experts/[expertId]/hooks/useChooseAnotherTime";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import {
  mentorshipCheckoutBlocked,
  mentorshipCheckoutBlockedLabel,
  planRoomWarning,
  planStartMovedSchema,
  planStartNotice,
  planTermsChangedSchema,
  roomUnconfirmedSchema,
  unplacedSessions,
  type PlanRoom,
} from "@/schemas/plan-feasibility";
import { PLAN_CLIENTS_FULL_MESSAGE } from "@/schemas/plan-clients";
import {
  mentorshipSearchParamsSchema,
  type MentorshipSearchParams,
} from "@/schemas/checkout";

import type { ExpertProfile, MentorshipPlan } from "@prisma/client";

import {
  CheckoutDetailRow,
  CheckoutNotice,
  CheckoutWhen,
  hoursText,
} from "@/app/checkout/components/CheckoutSplit";
import {
  type CheckoutPlanAdapter,
  type CheckoutSearchParams,
  type FooterContext,
} from "../components/PlanCheckoutShell";
import { firstCycleWindow, planTotalHours } from "@/lib/booking/entitlement";
import { CheckoutTotalNotes } from "../components/CheckoutTotals";
import { reportPaymentsError, type CheckoutApiError } from "../utils";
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

/** Why the buyer is sent back to the tick. */
const ASK_TO_TICK = "Tick this box before you pay.";
const ASK_AFTER_REFUSAL =
  "These are the latest numbers. Tick this box before you pay. You have not been charged.";
const PLAN_CHANGED =
  "The expert changed this plan, so this page now shows what it includes today. You have not been charged.";
const START_MOVED_AT_PAY =
  "This changed while you were on the page. You have not been charged.";

/** The buyer's explicit yes to sessions that may get no time; the server refuses without it. */
function RoomConfirm({
  warning,
  checked,
  onChange,
  ask,
  boxRef,
}: Readonly<{
  warning: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Shown at the tick after a press of Pay that needed it. */
  ask: string | null;
  boxRef: RefObject<HTMLButtonElement>;
}>) {
  const id = useId();
  return (
    <CheckoutNotice tone="warn" role="status">
      <p>{warning}</p>
      <div className="flex items-start gap-2">
        <Checkbox
          ref={boxRef}
          id={id}
          checked={checked}
          onCheckedChange={(next) => onChange(next === true)}
          aria-invalid={ask !== null}
          aria-describedby={ask ? `${id}-ask` : undefined}
          className="mt-0.5 border-current focus-visible:ring-2"
        />
        <label htmlFor={id}>
          I understand that some sessions may not get a time.
        </label>
      </div>
      {ask && (
        <p id={`${id}-ask`} role="alert" className="font-semibold">
          {ask}
        </p>
      )}
    </CheckoutNotice>
  );
}

/** Money leaves the buyer for this order: no organisation or credits cover it, and it is not free. */
function buyerPays({ pricing, purchaseFunding: { kind } }: FooterContext) {
  return pricing.total > 0 && (kind === "gateway" || kind === "split");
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

  // A start checkout moved at Pay, for the start the page was opened with.
  const requestedStart =
    effectiveSearchParams?.schedulingPeriodStartsAt ?? null;
  const [movedAtPay, setMovedAtPay] = useState<{
    requestedStart: string | null;
    startsAt: string;
    zone: string;
    afterRenewedPlan: boolean;
  } | null>(null);
  const moved =
    movedAtPay?.requestedStart === requestedStart ? movedAtPay : null;
  // The expert's room for this cadence over the first weeks, counting today's bookings.
  const feasibility = usePlanFeasibility(
    planId,
    moved?.startsAt ?? requestedStart,
    { renewsMentorshipId: effectiveSearchParams?.renewsMentorshipId },
  );
  const isRenewal = !!effectiveSearchParams?.renewsMentorshipId;
  // The read judged a renewal's own weeks only when it returned the renewal's start.
  const unjudgedRenewal = isRenewal && !feasibility?.renewalStartsAt;
  // The start the plan gets when the week asked for is full; the counts are from it, and Pay sends it.
  const laterStart =
    (unjudgedRenewal ? null : feasibility?.nextStartsAt) ??
    moved?.startsAt ??
    null;
  // A renewal sends the start it shows (the renewed plan's end at the earliest), so checkout can tell when that moved.
  const renewalStart = isRenewal ? feasibility?.renewalStartsAt : null;
  const startIso = laterStart ?? renewalStart ?? requestedStart;
  const blockedMessage = feasibility?.fullyBooked
    ? PLAN_CLIENTS_FULL_MESSAGE
    : (feasibility?.alreadyHeld ?? feasibility?.noFreeTime);

  // The zone the server cuts the first cycle in: the expert's scheduling zone.
  const cycleZone = feasibility?.zone ?? moved?.zone ?? null;

  // Checkout's own count wins over the page's read, for the start it was asked about.
  const saleKey = JSON.stringify([
    startIso,
    effectiveSearchParams?.renewsMentorshipId,
  ]);
  const [refused, setRefused] = useState<{
    saleKey: string;
    room: PlanRoom;
  } | null>(null);
  const pageRoom: PlanRoom | null = unjudgedRenewal ? null : feasibility;
  const room = refused?.saleKey === saleKey ? refused.room : pageRoom;
  const unplaced = room && !blockedMessage ? unplacedSessions(room) : 0;
  // A tick stands only for the start and the count it was given for.
  const tickKey = room
    ? JSON.stringify([saleKey, room.fits, room.needed])
    : null;
  const [tickedFor, setTickedFor] = useState<string | null>(null);
  const roomAccepted = tickKey !== null && tickedFor === tickKey;
  const [ask, setAsk] = useState<{ saleKey: string; text: string } | null>(
    null,
  );
  const tickRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (ask) tickRef.current?.focus();
  }, [ask]);
  const queryClient = useQueryClient();
  const [planChanged, setPlanChanged] = useState(false);
  const beforePay = useCallback(() => {
    if (unplaced === 0 || roomAccepted) {
      setPlanChanged(false);
      return true;
    }
    setAsk({ saleKey, text: ASK_TO_TICK });
    return false;
  }, [unplaced, roomAccepted, saleKey]);
  const onCheckoutRefusal = useCallback(
    (errorData: CheckoutApiError) => {
      const body = errorData.body ?? errorData;
      const later = planStartMovedSchema.safeParse(body);
      if (later.success) {
        const { nextStartsAt: startsAt, zone, afterRenewedPlan } = later.data;
        setMovedAtPay({ requestedStart, startsAt, zone, afterRenewedPlan });
        return true;
      }
      if (planTermsChangedSchema.safeParse(body).success) {
        setPlanChanged(true);
        setRefused(null);
        setTickedFor(null);
        for (const key of ["checkout-plan", "plan-feasibility"]) {
          void queryClient.invalidateQueries({ queryKey: [key, planId] });
        }
        return true;
      }
      const answer = roomUnconfirmedSchema.safeParse(body);
      if (!answer.success) return false;
      const { fits, needed, weeks } = answer.data;
      setRefused({ saleKey, room: { fits, needed, weeks } });
      setTickedFor(null);
      setAsk({ saleKey, text: ASK_AFTER_REFUSAL });
      return true;
    },
    [saleKey, requestedStart, queryClient, planId],
  );

  // The first cycle in `cycleZone`, so the buyer reads the dates the server stores.
  // A renewal shows no start until the server has named one.
  const shownStartIso = isRenewal
    ? (laterStart ?? renewalStart ?? null)
    : startIso;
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
    if (!startIso) {
      throw new Error("A start date is required for mentorships");
    }
    // The first cycle the buyer was shown must not have fully elapsed.
    if (cycleEnd && cycleEnd.getTime() < Date.now()) {
      throw new Error(START_PASSED);
    }
  }, [effectiveSearchParams, startIso, planData, cycleEnd]);

  // No item until the plan has loaded: the shell's reads about it need its id.
  const loadedPlanId = plan?.id;
  const renewsMentorshipId = effectiveSearchParams?.renewsMentorshipId;
  const planTermsShown = useMemo(
    () =>
      plan && {
        sessionsPerWeek: plan.sessionsPerWeek,
        sessionDurationInHours: plan.sessionDurationInHours,
        durationInMonths: plan.durationInMonths,
        durationInWeeks: plan.durationInWeeks ?? null,
      },
    [plan],
  );
  const checkoutPlanFields = useMemo(
    () =>
      startIso && loadedPlanId
        ? {
            appointmentType: "MENTORSHIP" as const,
            planId: loadedPlanId,
            schedulingPeriodStartsAt: startIso,
            renewsMentorshipId,
            planTermsShown,
          }
        : null,
    [startIso, renewsMentorshipId, loadedPlanId, planTermsShown],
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
      isRenewal || blockedMessage ? (
        <div className="space-y-2">
          {effectiveSearchParams?.renewsMentorshipId && (
            <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs text-foreground">
              {laterStart
                ? "Renewing your existing mentorship."
                : "Renewing your existing mentorship — your new period will start immediately after your current mentorship ends"}
            </div>
          )}
          {blockedMessage && (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-foreground"
            >
              {blockedMessage}
            </div>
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
        {/* Plans are paid at purchase; one session with a time ends the 48-hour refund. */}
        {ctx.taxContext.taxContextStatus === "loaded" && buyerPays(ctx) && (
          <p className="text-xs text-muted-foreground">
            You pay {ctx.formatPrice(ctx.pricing.total)} now. If{" "}
            {expertDetails?.user?.name ?? "your expert"} gives no session a time
            within 48 hours, you&apos;re refunded in full.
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
    acceptedUnplacedSessions:
      roomAccepted && unplaced > 0 ? unplaced : undefined,
    beforePay,
    onCheckoutRefusal,
    renderAbovePay: (ctx) => {
      const warning =
        unplaced > 0 && room
          ? planRoomWarning(room, {
              totalSessions,
              sessionMinutes: Math.round(sessionDurationInHours * 60),
              buyerPays: buyerPays(ctx),
            })
          : null;
      const startNotice =
        laterStart && cycleZone && !blockedMessage
          ? planStartNotice(
              laterStart,
              cycleZone,
              laterStart === moved?.startsAt && moved?.afterRenewedPlan,
            )
          : null;
      if (!planChanged && !startNotice && !warning) return null;
      return (
        <>
          {planChanged && (
            <CheckoutNotice tone="warn">
              <p>{PLAN_CHANGED}</p>
            </CheckoutNotice>
          )}
          {startNotice && (
            <CheckoutNotice tone="warn" role={moved ? "alert" : "status"}>
              <p>{startNotice}</p>
              {moved && <p>{START_MOVED_AT_PAY}</p>}
            </CheckoutNotice>
          )}
          {warning && (
            <RoomConfirm
              warning={warning}
              checked={roomAccepted}
              onChange={(checked) => {
                setTickedFor(checked ? tickKey : null);
                setAsk(null);
              }}
              ask={!roomAccepted && ask?.saleKey === saleKey ? ask.text : null}
              boxRef={tickRef}
            />
          )}
        </>
      );
    },
    // The server's per-viewer answer: an existing client is never fully booked.
    soldOut: mentorshipCheckoutBlocked(feasibility),
    soldOutLabel: mentorshipCheckoutBlockedLabel(feasibility),
    mockFlow: {
      kind: "direct",
      successTitle: "✅ Mentorship Activated Successfully!",
      confirmation: confirmationText,
    },
    preflight,
  };
}
