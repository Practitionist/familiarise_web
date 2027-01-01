"use client";

import { BookingSteps } from "@/components/booking/BookingSteps";
import { BookingSummary } from "@/components/booking/BookingSummary";
import { HELD_BY_SOMEONE_ELSE } from "@/components/booking/NotifyWhenFreeButton";
import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { PlanPicker } from "./PlanPicker";
import * as Sentry from "@sentry/nextjs";
import { CheckCircle2 } from "lucide-react";
import { useSession } from "@/lib/auth-client";
import { BOOKING_BLOCK_COPY, bookingBlockFor } from "./booking-access";
import {
  bookTimeHref,
  requestForApprovalBody,
  seatClashAnswerSchema,
  type ClashingSeat,
} from "@/lib/booking/picked-time";
import { ApiResponseError, requireJsonResponse } from "@/lib/fetch-helpers";
import {
  isExpectedRefusal,
  userMessageFrom,
} from "@/lib/errors/client-refusal";
import { useRouter, useSearchParams } from "next/navigation";
import { z } from "zod";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { PricingOption } from "../defaults";
import { ZoneSwitch } from "@/components/scheduling/ZoneSwitch";
import type { DisplayZone } from "@/lib/time/use-display-zone";
import { formatClockTime, formatDayLabel } from "@/lib/time/display";
import { canonicalZone } from "@/lib/time/viewer-zone";
import { consultationKeyFacts, hoursShort } from "@/lib/explore/plan-facts";
import { cn } from "@/utils/tailwind";
import {
  consumePurchaseIntent,
  stashPurchaseIntent,
} from "@/utils/purchase-intent";
import { useToast } from "@/hooks/use-toast";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import type { BookingMode } from "@prisma/client";
import {
  EXPERT_PAUSED_HINT,
  consultationCtaFor,
} from "@/lib/booking/booking-mode";
import { PRIMARY } from "@/components/explore/details/styles";
import { REFUND_POLICY_COPY } from "@/lib/payments/operations/refund-policy-copy";
import {
  DIALOG_BOX,
  DIALOG_FOOTER,
  DIALOG_OUTLINE,
  DIALOG_PRIMARY,
  DIALOG_THEME,
  DIALOG_TITLE,
} from "./dialog-theme";
import { timeRange } from "@/lib/time/time-range";
import { authHref, onboardingHref } from "@/lib/navigation/auth-return";
import { replaceUrl } from "@/lib/navigation/history";

/** "Book this time" from a waitlist notice: the plan's dialog opens on that time. */
const bookLinkSchema = z.object({
  action: z.literal("book"),
  plan: z.string().min(1),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
});

/** The dialog's steps. On a phone each shows alone; from `md` up Date and Time share the first screen. */
const BOOKING_STEPS = ["Date", "Time", "Review"] as const;
const DATE_STEP = 0;
const TIME_STEP = 1;
const REVIEW_STEP = 2;

/** No times held by someone else, for any plan. */
const NO_HELD: {
  planId: string;
  starts: ReadonlyMap<number, number>;
} = { planId: "", starts: new Map() };

/** Back from checkout after the chosen time was refused: the plan's dialog opens, nothing picked. */
const chooseAgainLinkSchema = z.object({
  conflict: z.literal("1"),
  plan: z.string().min(1),
  /** The refused time; anything unreadable opens the picker on its usual day. */
  day: z.string().datetime().optional().catch(undefined),
});

interface ExpertDetailsForBooking {
  id: string;
  /** Absent on older payloads; INSTANT then. */
  bookingMode?: BookingMode;
  /** False while the expert has paused new bookings of every kind. */
  isAcceptingRequests?: boolean;
  consultationPlans: Array<{
    id: string;
    durationInHours: number;
  }>;
}

interface ConsultationPricingToggleProps {
  consultationOptions: PricingOption[];
  /** The plan the page has selected; an id not in `consultationOptions` reads as the first. */
  selectedPlanId: string;
  onSelectPlanId: (planId: string) => void;
  expertDetails: ExpertDetailsForBooking;
  handleConsultationBooking: (
    consultationPlanId: string,
    pick: SingleTimeValue,
  ) => void;
  /** The zone every time in the dialog is drawn in, with its device-zone switch. */
  displayZone: DisplayZone;
  /** The signed-in buyer, so their own busy times read taken. */
  learnerUserId?: string;
  /** Set when the page is entered after a taken-time refusal; the next read skips the cache. */
  bypassRef?: MutableRefObject<boolean>;
  onRefreshSlots?: () => void;
  onDurationChange?: (durationInHours: number) => void;
}

function ConsultationReview({
  option,
  pick,
  zone,
  seat,
}: Readonly<{
  option: PricingOption;
  pick: SingleTimeValue;
  zone: string;
  /** The learner's own class or webinar then, once the request door has named it. */
  seat: ClashingSeat | null;
}>) {
  const { formatBuyerPrice, noteFor } = useBuyerPrice();
  const startsAt = new Date(pick.startsAt);
  const endsAt = new Date(pick.endsAt);
  const note = noteFor(option.pricePaise);
  return (
    <div className="space-y-4 p-4 sm:p-6">
      <BookingSummary
        title={option.title}
        price={formatBuyerPrice(option.pricePaise)}
        unit={note ? `/ session · ${note}` : "/ session"}
      >
        <p className="font-medium text-foreground">
          {formatDayLabel(startsAt, { zone })},{" "}
          {timeRange(startsAt, endsAt, zone, { clock: "grid" })}
        </p>
        <p title={canonicalZone(zone)}>Times in {canonicalZone(zone)}</p>
        <p>{option.duration} consultation</p>
        <p>No booking fee. The total is shown before you pay.</p>
      </BookingSummary>
      {seat && (
        <p
          role="alert"
          className="rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3 text-sm font-bold"
        >
          You already have a {seat.event} at{" "}
          {formatClockTime(new Date(seat.startsAt), { zone })}. Ask anyway?
        </p>
      )}
      <div className="rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3 text-sm">
        <p className="font-bold">If you cancel</p>
        <ul>
          {REFUND_POLICY_COPY.consultationTiers.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p className="mt-1">{REFUND_POLICY_COPY.expertCancel}</p>
        <p className="mt-1">{REFUND_POLICY_COPY.orgNote}</p>
      </div>
    </div>
  );
}

/** The learner's own seat a refused request names; null for any other refusal. */
function seatNamedBy(error: unknown): ClashingSeat | null {
  const body = error instanceof ApiResponseError ? error.body : null;
  return seatClashAnswerSchema.safeParse(body).data?.seat ?? null;
}

const STEP_BUTTON_CLASS = cn(DIALOG_PRIMARY, "w-full sm:w-auto sm:px-8");

/** A request the server accepted, shown in its plan's dialog until it closes. */
type SentRequest = { planId: string; startsAt: string; endsAt: string };

/** The dialog's success state: what was asked for, and that nothing is charged yet. */
function RequestSent({
  request,
  zone,
  onDone,
}: Readonly<{ request: SentRequest; zone: string; onDone: () => void }>) {
  const startsAt = new Date(request.startsAt);
  const endsAt = new Date(request.endsAt);
  return (
    <>
      <DialogBody>
        <div
          role="status"
          className="flex flex-col items-center gap-3 p-6 text-center sm:p-10"
        >
          <CheckCircle2 className="h-8 w-8 text-page-deep" aria-hidden />
          <p className="text-lg font-bold">Request sent</p>
          <p className="font-semibold">
            {formatDayLabel(startsAt, { zone })},{" "}
            {timeRange(startsAt, endsAt, zone, { clock: "grid" })}
          </p>
          <p className="text-zinc-400">
            The expert will confirm or decline soon. You pay only once they
            confirm.
          </p>
        </div>
      </DialogBody>
      <div className={DIALOG_FOOTER}>
        <button type="button" className={STEP_BUTTON_CLASS} onClick={onDone}>
          Done
        </button>
      </div>
    </>
  );
}

/** Next or Continue moves the dialog on; Continue waits for a picked time. */
function StepAdvanceButtons({
  step,
  hasPick,
  onStep,
}: Readonly<{
  step: number;
  hasPick: boolean;
  onStep: (step: number) => void;
}>) {
  if (step === DATE_STEP) {
    return (
      <>
        <button
          type="button"
          className={cn(STEP_BUTTON_CLASS, "md:hidden")}
          onClick={() => onStep(TIME_STEP)}
        >
          Next
        </button>
        <button
          type="button"
          className={cn(STEP_BUTTON_CLASS, "hidden md:inline-flex")}
          disabled={!hasPick}
          onClick={() => onStep(REVIEW_STEP)}
        >
          Continue
        </button>
      </>
    );
  }
  return (
    <button
      type="button"
      className={STEP_BUTTON_CLASS}
      disabled={!hasPick}
      onClick={() => onStep(REVIEW_STEP)}
    >
      Continue
    </button>
  );
}

/** Back, the step buttons, and on Review the checkout or request action. */
function ConsultationDialogFooter({
  step,
  hasPick,
  hint,
  confirmLabel,
  confirmDisabled,
  onStep,
  onConfirm,
}: Readonly<{
  step: number;
  hasPick: boolean;
  hint: string | null;
  confirmLabel: string;
  confirmDisabled: boolean;
  onStep: (step: number) => void;
  onConfirm: () => void;
}>) {
  return (
    <div className="flex shrink-0 flex-col items-stretch gap-2 border-t-[1.5px] border-page-line px-4 py-4 sm:items-end sm:px-6">
      {hint && <p className="text-right text-sm text-zinc-400">{hint}</p>}
      <div className="flex w-full flex-col-reverse gap-2.5 sm:w-auto sm:flex-row">
        {step > DATE_STEP && (
          <button
            type="button"
            className={cn(DIALOG_OUTLINE, "w-full sm:w-auto")}
            onClick={() => onStep(step - 1)}
          >
            Back
          </button>
        )}
        {step === REVIEW_STEP ? (
          <button
            type="button"
            className={STEP_BUTTON_CLASS}
            onClick={onConfirm}
            disabled={confirmDisabled}
          >
            {confirmLabel}
          </button>
        ) : (
          <StepAdvanceButtons step={step} hasPick={hasPick} onStep={onStep} />
        )}
      </div>
    </div>
  );
}

export default function ConsultationPricingToggle({
  consultationOptions,
  selectedPlanId,
  onSelectPlanId,
  handleConsultationBooking,
  displayZone,
  expertDetails,
  learnerUserId,
  bypassRef,
  onRefreshSlots,
  onDurationChange,
}: Readonly<ConsultationPricingToggleProps>) {
  const { data: session } = useSession();
  const router = useRouter();
  const { toast } = useToast();
  const { formatBuyerPrice, noteFor } = useBuyerPrice();
  // The active plan is tracked by id so plans that share a duration (e.g. two
  // 1-hour consultations) remain independently selectable and bookable.
  const activeConsultationOption = consultationOptions.some(
    (opt) => opt.id === selectedPlanId,
  )
    ? selectedPlanId
    : (consultationOptions[0]?.id ?? "");
  const [dialogPlanId, setDialogPlanId] = useState<string | null>(null);
  // A pick and the held times belong to the plan they were made on: another
  // plan, chosen here or in the page's plan switcher, shows neither.
  const [planPick, setPlanPick] = useState<{
    planId: string;
    value: SingleTimeValue;
  } | null>(null);
  const pick =
    planPick?.planId === activeConsultationOption ? planPick.value : null;
  const setPick = useCallback(
    (value: SingleTimeValue | null) =>
      setPlanPick(value ? { planId: activeConsultationOption, value } : null),
    [activeConsultationOption],
  );
  // The learner's own seat at the picked time, kept with the start it was named for.
  const [clash, setClash] = useState<{
    pickedStart: string;
    seat: ClashingSeat;
  } | null>(null);
  const clashingSeat =
    pick && clash?.pickedStart === pick.startsAt ? clash.seat : null;
  const [step, setStep] = useState(DATE_STEP);
  const [sent, setSent] = useState<SentRequest | null>(null);
  // Review needs a time: a pick dropped there (taken, or sent) shows the times again.
  const shownStep = step === REVIEW_STEP && !pick ? TIME_STEP : step;
  // Times the request door said someone else holds: shown taken with "Notify me".
  const [held, setHeld] = useState(NO_HELD);
  const heldStarts =
    held.planId === activeConsultationOption ? held.starts : NO_HELD.starts;
  const [isRequestingApproval, setIsRequestingApproval] = useState(false);
  // A taken time to open on: asked to wait on before signing in, or refused at checkout.
  const [revealTakenAt, setRevealTakenAt] = useState<string | null>(null);

  const activePlanOption = useMemo(
    () =>
      consultationOptions.find((opt) => opt.id === activeConsultationOption),
    [activeConsultationOption, consultationOptions],
  );

  const selectedDuration = activePlanOption?.durationInHours ?? 1;
  const mode = expertDetails.bookingMode ?? "INSTANT";
  const requestMode = mode === "REQUEST";

  useEffect(() => {
    onDurationChange?.(selectedDuration);
  }, [selectedDuration, onDurationChange]);

  const paused = expertDetails.isAcceptingRequests === false;
  const cta = consultationCtaFor(mode);

  const choosePlan = (planId: string) => {
    onSelectPlanId(planId);
    setPlanPick(null);
    setHeld(NO_HELD);
    setSent(null);
    setStep(DATE_STEP);
  };

  const closeDialog = () => {
    // The visitor is done with the linked time: a reload must not reopen it.
    const query = new URLSearchParams(window.location.search);
    if (bookLinkSchema.safeParse(Object.fromEntries(query)).success) {
      for (const name of ["action", "startsAt", "endsAt"]) query.delete(name);
      replaceUrl(`${window.location.pathname}?${query.toString()}`);
    }
    setDialogPlanId(null);
    setSent(null);
    setStep(DATE_STEP);
  };

  // A pick stashed before the sign-in bounce comes back once per mount; the
  // picker clears it if the time has gone since.
  const purchaseIntentConsumedRef = useRef(false);
  // One Idempotency-Key per (plan, time) attempt; a retry of the same attempt resends it.
  const requestAttemptRef = useRef<{ selection: string; key: string } | null>(
    null,
  );
  const userId = session?.user?.id;
  const searchParams = useSearchParams();
  // Checkout's "choose another time" link discards any saved pick: the buyer is choosing again.
  const choosingAgain = useMemo(
    () =>
      !!searchParams &&
      chooseAgainLinkSchema.safeParse(
        Object.fromEntries(searchParams.entries()),
      ).success,
    [searchParams],
  );
  useEffect(() => {
    if (purchaseIntentConsumedRef.current || !userId) return;
    purchaseIntentConsumedRef.current = true;
    const intent = consumePurchaseIntent(expertDetails.id);
    if (!intent || choosingAgain) return;
    const intentPlan = consultationOptions.find(
      (opt) => opt.id === intent.consultationPlanId,
    );
    if (!intentPlan) return;
    onSelectPlanId(intentPlan.id);
    setDialogPlanId(intentPlan.id);
    if (intent.waitOn) {
      setRevealTakenAt(intent.slot.startsAt);
      setStep(TIME_STEP);
      toast({
        title: "Welcome back",
        description: "Press Notify me on the time you wanted.",
      });
      return;
    }
    const { startsAt, endsAt, type, availabilityWindowId } = intent.slot;
    setPlanPick({
      planId: intentPlan.id,
      value: {
        startsAt,
        endsAt,
        ...(type && availabilityWindowId
          ? { window: { id: availabilityWindowId, type } }
          : {}),
      },
    });
    setStep(REVIEW_STEP);
    toast({
      title: "Welcome back",
      description: "The time you picked before signing in is selected.",
    });
  }, [
    userId,
    choosingAgain,
    expertDetails.id,
    consultationOptions,
    toast,
    onSelectPlanId,
  ]);

  // Set once a link's time is in the dialog, or this dialog wrote the link itself.
  const bookLinkConsumedRef = useRef(false);
  // Back from sign-in rebuilds this page from its address, so a guest's pick goes there first.
  const keepPickInAddress = (planId: string, value: SingleTimeValue) => {
    bookLinkConsumedRef.current = true;
    const href = bookTimeHref(expertDetails.id, planId, value);
    replaceUrl(href);
    return href;
  };

  const sendToSignIn = (kept?: { planId: string; value: SingleTimeValue }) => {
    // The return drops the choose-again link, which would discard the pick stashed for it.
    const query = new URLSearchParams(window.location.search);
    if (choosingAgain) {
      query.delete("conflict");
      query.delete("plan");
      query.delete("day");
    }
    const search = query.toString();
    const callbackUrl = `${window.location.pathname}${search ? `?${search}` : ""}`;
    const returnTo = kept ? keepPickInAddress(kept.planId, kept.value) : null;
    router.push(authHref("signin", callbackUrl, returnTo));
  };

  // A signed-out "Notify me" signs in first and comes back to this dialog.
  const notifyAfterSignIn = (planId: string) =>
    session?.user?.id
      ? undefined
      : (taken: SingleTimeValue) => {
          stashPurchaseIntent({
            expertId: expertDetails.id,
            consultationPlanId: planId,
            slot: { startsAt: taken.startsAt, endsAt: taken.endsAt },
            waitOn: true,
          });
          sendToSignIn();
        };

  // A notice link opens its plan's dialog once, with the time picked; the
  // picker then reads whether it is still free and which row it comes from.
  // Checkout's "choose another time" opens the same dialog with nothing picked.
  useEffect(() => {
    if (bookLinkConsumedRef.current || !searchParams) return;
    const query = Object.fromEntries(searchParams.entries());
    const link = bookLinkSchema.safeParse(query);
    const chooseAgain = chooseAgainLinkSchema.safeParse(query);
    let planId: string | null = null;
    if (link.success) planId = link.data.plan;
    else if (chooseAgain.success) planId = chooseAgain.data.plan;
    if (!planId || !consultationOptions.some((opt) => opt.id === planId)) {
      return;
    }
    bookLinkConsumedRef.current = true;
    onSelectPlanId(planId);
    setDialogPlanId(planId);
    setPlanPick(
      link.success
        ? {
            planId,
            value: { startsAt: link.data.startsAt, endsAt: link.data.endsAt },
          }
        : null,
    );
    const refused = chooseAgain.success ? chooseAgain.data.day : undefined;
    const reopenDay = refused && Date.parse(refused) > Date.now();
    if (reopenDay) setRevealTakenAt(refused);
    if (link.success) setStep(REVIEW_STEP);
    else setStep(reopenDay ? TIME_STEP : DATE_STEP);
  }, [searchParams, consultationOptions, onSelectPlanId]);

  const handleRequestForApproval = async (planId: string) => {
    if (!pick) {
      toast({ title: "Pick a time first", variant: "destructive" });
      return;
    }

    if (!session?.user?.id) {
      // Guests sign in first; the pick rides through the bounce in session
      // storage and is restored above.
      stashPurchaseIntent({
        expertId: expertDetails.id,
        consultationPlanId: planId,
        slot: {
          startsAt: pick.startsAt,
          endsAt: pick.endsAt,
          type: pick.window?.type,
          availabilityWindowId: pick.window?.id,
        },
      });
      sendToSignIn({ planId, value: pick });
      return;
    }

    const activePlan = expertDetails.consultationPlans.find(
      (plan) => plan.id === planId,
    );
    if (!activePlan) {
      toast({
        title: "This consultation isn't available right now",
        variant: "destructive",
      });
      return;
    }

    setIsRequestingApproval(true);
    try {
      const selection = `${activePlan.id}|${pick.startsAt}|${pick.endsAt}`;
      if (requestAttemptRef.current?.selection !== selection) {
        requestAttemptRef.current = {
          selection,
          // Random v4, not newId(): an idempotency key.
          key: `rq_${globalThis.crypto.randomUUID().replace(/-/g, "")}`,
        };
      }

      const response = await fetch("/api/scheduling/request-for-approval", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": requestAttemptRef.current.key,
        },
        body: JSON.stringify(
          requestForApprovalBody({
            expertProfileId: expertDetails.id,
            consultationPlanId: activePlan.id,
            pick,
            acceptSeatClash: clashingSeat ? true : undefined,
          }),
        ),
      });

      // Never bare response.json(): an edge 504/HTML page would throw a
      // SyntaxError into the toast instead of the server's reason.
      await requireJsonResponse(
        response,
        "Failed to submit request for approval",
      );
      requestAttemptRef.current = null;

      toast({
        title: "Request sent",
        description:
          "The expert will confirm or decline soon. You pay only once they confirm.",
        variant: "default",
      });
      setSent({ planId, startsAt: pick.startsAt, endsAt: pick.endsAt });
      setPick(null);
      // The requested time is now held, so the next read skips the browser cache.
      if (bypassRef) bypassRef.current = true;
      onRefreshSlots?.();
    } catch (error) {
      if (
        error instanceof ApiResponseError &&
        error.code === "ONBOARDING_REQUIRED"
      ) {
        router.push(onboardingHref(keepPickInAddress(planId, pick)));
        return;
      }
      const seat = seatNamedBy(error);
      if (seat) {
        setClash({ pickedStart: pick.startsAt, seat });
        return;
      }
      console.warn("Request for approval failed", error);
      if (
        error instanceof ApiResponseError &&
        error.code &&
        HELD_BY_SOMEONE_ELSE.has(error.code)
      ) {
        const heldAt = Date.parse(pick.startsAt);
        // The picker says so inline and opens its taken times.
        setHeld((prev) => ({
          planId,
          starts: new Map([
            ...(prev.planId === planId ? prev.starts : []),
            [heldAt, Date.now()],
          ]),
        }));
        setPick(null);
        // The next read skips the browser cache, so it answers for this time.
        if (bypassRef) bypassRef.current = true;
        onRefreshSlots?.();
        return;
      }
      // A modelled refusal carries a sentence written for the buyer; anything
      // else (a crash, an edge page, no network) gets fixed copy and Sentry.
      const refused =
        isExpectedRefusal(error) &&
        error instanceof ApiResponseError &&
        error.code !== undefined;
      if (!isExpectedRefusal(error)) {
        Sentry.captureException(error, {
          tags: { subsystem: "client", flow: "request-for-approval" },
        });
      }
      toast({
        title: "Couldn't send your request",
        description: refused
          ? userMessageFrom(error)
          : "Please try again in a moment.",
        variant: "destructive",
      });
    } finally {
      setIsRequestingApproval(false);
    }
  };

  let confirmLabel: string = cta.label;
  if (isRequestingApproval) confirmLabel = "Submitting...";
  else if (clashingSeat) confirmLabel = "Ask anyway";

  const handleBookNowClick = (planId: string) => {
    if (planId !== activeConsultationOption) choosePlan(planId);
    setStep(DATE_STEP);
    setDialogPlanId(planId);
  };

  if (consultationOptions.length === 0) {
    return (
      <div className="w-full py-6 text-zinc-600">
        <p>No consultation plans available at the moment.</p>
      </div>
    );
  }

  const picker = (
    <PlanPicker
      label="Consultation plan"
      choices={consultationOptions.map((option) => ({
        id: option.id,
        name: option.title,
        length: hoursShort(option.durationInHours ?? 1),
        pricePaise: option.pricePaise,
      }))}
      value={activeConsultationOption}
      onChange={choosePlan}
    />
  );

  const bookingBlock = bookingBlockFor(session?.user, expertDetails.id);
  if (bookingBlock) {
    const copy = BOOKING_BLOCK_COPY[bookingBlock];
    return (
      <div className="w-full">
        {picker}
        <div className="mt-3.5 rounded-r-xl border-l-4 border-page-deep bg-white px-3.5 py-3">
          <h3 className="text-lg font-bold">{copy.title}</h3>
          <p>{copy.body}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full">
      {picker}

      <div>
        {consultationOptions.map((option) => {
          const isActive = activeConsultationOption === option.id;
          const sentHere = sent?.planId === option.id ? sent : null;
          return (
            <div
              key={option.id}
              className={
                isActive
                  ? "block duration-300 animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none"
                  : "hidden"
              }
            >
              <p className="mt-3.5 whitespace-nowrap font-headline text-[clamp(3rem,4.4vw,3.875rem)] font-extrabold leading-none tracking-[-0.045em]">
                {formatBuyerPrice(option.pricePaise)}
              </p>
              <p>
                per session
                {noteFor(option.pricePaise)
                  ? ` · ${noteFor(option.pricePaise)}`
                  : ""}{" "}
                ·{" "}
                {consultationKeyFacts({
                  durationInHours: option.durationInHours ?? 1,
                })}
              </p>

              <button
                type="button"
                className={cn(PRIMARY, "mt-3 w-full")}
                onClick={() => handleBookNowClick(option.id)}
              >
                {requestMode ? "Request to book" : "Book now"}
              </button>
              <p className="mt-2 text-sm">
                No booking fee. The total is shown before you pay.
              </p>
              {requestMode && (
                <p className="mt-2 text-sm">
                  Each request is approved by the expert. You pay only once they
                  confirm.
                </p>
              )}
              <Dialog
                open={dialogPlanId === option.id}
                onOpenChange={(open) => {
                  if (open) setDialogPlanId(option.id);
                  else closeDialog();
                }}
              >
                {/* Centred, with a gutter on every side and never taller than the
                    screen: the header and the checkout button stay put and only
                    the middle scrolls. Width steps up with the screen. */}
                <DialogContent
                  style={DIALOG_THEME.style}
                  className={cn(
                    DIALOG_BOX,
                    DIALOG_THEME.className,
                    "sm:max-w-[640px] md:max-w-[880px] lg:max-w-[960px] xl:max-w-[1050px]",
                  )}
                >
                  <DialogHeader className="shrink-0 border-b-[1.5px] border-page-line p-4 pr-16 text-left sm:p-6 sm:pr-16">
                    <DialogTitle className={DIALOG_TITLE}>
                      Book {option.title}
                    </DialogTitle>
                    <DialogDescription className="text-base text-zinc-400">
                      {sentHere
                        ? "Your request is with the expert."
                        : `Select a date and time for your ${option.duration} consultation`}
                    </DialogDescription>
                    <ZoneSwitch
                      zone={displayZone.zone}
                      usingDeviceZone={displayZone.usingDeviceZone}
                      canSwitch={displayZone.canSwitch}
                      onToggle={displayZone.toggle}
                      times={pick ? [new Date(pick.startsAt)] : undefined}
                      className="pt-1 text-zinc-400 [&_button]:text-zinc-100"
                    />
                  </DialogHeader>
                  {sentHere ? (
                    <RequestSent
                      request={sentHere}
                      zone={displayZone.zone}
                      onDone={closeDialog}
                    />
                  ) : (
                    <>
                      <div className="shrink-0">
                        <BookingSteps
                          steps={BOOKING_STEPS}
                          current={shownStep}
                        />
                      </div>
                      <DialogBody>
                        {/* Kept mounted on Review so a time taken meanwhile is still dropped. */}
                        <div
                          className={cn(
                            "p-4 sm:p-6",
                            shownStep === REVIEW_STEP && "hidden",
                          )}
                        >
                          <SingleTimePicker
                            expertId={expertDetails.id}
                            sessionMinutes={Math.round(
                              (option.durationInHours ?? 1) * 60,
                            )}
                            zone={displayZone.zone}
                            theme="dark"
                            audience="buyer"
                            purpose={requestMode ? "request" : "book"}
                            settled={Number(option.pricePaise ?? 0) <= 0}
                            learnerUserId={learnerUserId}
                            overOwnSeats
                            heldStarts={heldStarts}
                            notifyPlan={{
                              planKind: "CONSULTATION",
                              planId: option.id,
                              onSignIn: notifyAfterSignIn(option.id),
                            }}
                            revealTakenAt={revealTakenAt}
                            bypassRef={bypassRef}
                            value={pick}
                            onChange={setPick}
                            paneClassNames={{
                              month: cn(
                                shownStep !== DATE_STEP && "hidden md:block",
                              ),
                              times: cn(
                                shownStep !== TIME_STEP && "hidden md:block",
                              ),
                            }}
                          />
                        </div>
                        {shownStep === REVIEW_STEP && pick && (
                          <ConsultationReview
                            option={option}
                            pick={pick}
                            zone={displayZone.zone}
                            seat={clashingSeat}
                          />
                        )}
                      </DialogBody>
                      <ConsultationDialogFooter
                        step={shownStep}
                        hasPick={pick !== null}
                        hint={paused ? EXPERT_PAUSED_HINT : cta.hint}
                        confirmLabel={confirmLabel}
                        confirmDisabled={
                          !pick || paused || isRequestingApproval
                        }
                        onStep={setStep}
                        onConfirm={() => {
                          if (cta.action === "request") {
                            void handleRequestForApproval(option.id);
                          } else if (pick) {
                            if (!userId) keepPickInAddress(option.id, pick);
                            handleConsultationBooking(option.id, pick);
                          }
                        }}
                      />
                    </>
                  )}
                </DialogContent>
              </Dialog>
            </div>
          );
        })}
      </div>
    </div>
  );
}
