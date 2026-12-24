"use client";

import { BookingSteps } from "@/components/booking/BookingSteps";
import { BookingSummary } from "@/components/booking/BookingSummary";
import { HELD_BY_SOMEONE_ELSE } from "@/components/booking/NotifyWhenFreeButton";
import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import * as Sentry from "@sentry/nextjs";
import { motion } from "framer-motion";
import { CheckCircle2 } from "lucide-react";
import { useSession } from "@/lib/auth-client";
import { BOOKING_BLOCK_COPY, bookingBlockFor } from "./booking-access";
import {
  bookTimeHref,
  requestForApprovalBody,
} from "@/lib/booking/picked-time";
import { ApiResponseError, requireJsonResponse } from "@/lib/fetch-helpers";
import {
  isExpectedRefusal,
  userMessageFrom,
} from "@/lib/errors/client-refusal";
import Link from "next/link";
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
import { formatDayLabel } from "@/lib/time/display";
import { canonicalZone } from "@/lib/time/viewer-zone";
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
import { timeRange } from "@/lib/time/time-range";
import { authHref } from "@/lib/navigation/auth-return";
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
}: Readonly<{ option: PricingOption; pick: SingleTimeValue; zone: string }>) {
  const { formatBuyerPrice, noteFor } = useBuyerPrice();
  const startsAt = new Date(pick.startsAt);
  const endsAt = new Date(pick.endsAt);
  const note = noteFor(option.pricePaise);
  return (
    <div className="dark p-4 sm:p-6 lg:p-8">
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
      </BookingSummary>
    </div>
  );
}

const STEP_BUTTON_CLASS =
  "bg-white text-zinc-900 hover:bg-zinc-100 font-medium px-8 h-12 text-base w-full sm:w-auto";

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
          <CheckCircle2 className="h-8 w-8 text-emerald-400" aria-hidden />
          <p className="text-lg font-semibold">Request sent</p>
          <p className="text-sm text-zinc-200">
            {formatDayLabel(startsAt, { zone })},{" "}
            {timeRange(startsAt, endsAt, zone, { clock: "grid" })}
          </p>
          <p className="text-sm text-zinc-400">
            The expert will confirm or decline soon. You pay only once they
            confirm.
          </p>
        </div>
      </DialogBody>
      <div className="flex shrink-0 justify-end rounded-b-2xl border-t border-zinc-800 bg-zinc-800/50 px-4 py-4 sm:px-6 lg:px-8">
        <Button className={STEP_BUTTON_CLASS} onClick={onDone}>
          Done
        </Button>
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
        <Button
          className={cn(STEP_BUTTON_CLASS, "md:hidden")}
          onClick={() => onStep(TIME_STEP)}
        >
          Next
        </Button>
        <Button
          className={cn(STEP_BUTTON_CLASS, "hidden md:inline-flex")}
          disabled={!hasPick}
          onClick={() => onStep(REVIEW_STEP)}
        >
          Continue
        </Button>
      </>
    );
  }
  return (
    <Button
      className={STEP_BUTTON_CLASS}
      disabled={!hasPick}
      onClick={() => onStep(REVIEW_STEP)}
    >
      Continue
    </Button>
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
    <div className="shrink-0 bg-zinc-800/50 px-4 sm:px-6 lg:px-8 py-4 sm:py-5 flex flex-col items-stretch sm:items-end gap-2 rounded-b-2xl border-t border-zinc-800">
      {hint && <p className="text-xs text-zinc-400 text-right">{hint}</p>}
      <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
        {step > DATE_STEP && (
          <Button
            variant="outline"
            className="h-12 w-full border-zinc-700 bg-transparent px-6 text-zinc-200 hover:bg-zinc-800 hover:text-white sm:w-auto"
            onClick={() => onStep(step - 1)}
          >
            Back
          </Button>
        )}
        {step === REVIEW_STEP ? (
          <Button
            className={STEP_BUTTON_CLASS}
            onClick={onConfirm}
            disabled={confirmDisabled}
          >
            {confirmLabel}
          </Button>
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

  const handleBookNowClick = (planId: string) => {
    if (planId !== activeConsultationOption) choosePlan(planId);
    setStep(DATE_STEP);
    setDialogPlanId(planId);
  };

  if (consultationOptions.length === 0) {
    return (
      <div className="w-full p-8 text-center text-zinc-400">
        <p>No consultation plans available at the moment.</p>
      </div>
    );
  }

  const bookingBlock = bookingBlockFor(session?.user, expertDetails.id);
  if (bookingBlock) {
    const copy = BOOKING_BLOCK_COPY[bookingBlock];
    return (
      <div className="w-full p-8 text-center space-y-3">
        <h3 className="text-2xl font-medium tracking-tight text-zinc-300">
          {copy.title}
        </h3>
        <p className="text-zinc-500">{copy.body}</p>
      </div>
    );
  }

  return (
    <Tabs
      value={activeConsultationOption}
      onValueChange={choosePlan}
      className="w-full space-y-5"
    >
      {/* Segmented pill duration toggle */}
      <TabsList className="relative flex p-1 bg-white/[0.06] rounded-2xl border border-white/[0.08] backdrop-blur-sm h-auto">
        {consultationOptions.map((option) => {
          const isActive = activeConsultationOption === option.id;
          return (
            <TabsTrigger
              key={option.id}
              value={option.id}
              title={option.title}
              className="relative min-w-0 flex-1 py-2.5 text-xs sm:text-sm font-medium rounded-xl data-[state=active]:text-zinc-900 data-[state=active]:bg-transparent data-[state=active]:shadow-none text-zinc-400 transition-colors duration-300 z-10 h-auto whitespace-nowrap"
            >
              {isActive && (
                <motion.div
                  layoutId="consultation-duration-pill"
                  className="absolute inset-0 bg-white rounded-xl shadow-sm"
                  transition={{ type: "spring", bounce: 0.15, duration: 0.35 }}
                />
              )}
              <span className="relative z-10 truncate">{option.title}</span>
            </TabsTrigger>
          );
        })}
      </TabsList>

      <div className="grid grid-cols-1 gap-4">
        {consultationOptions.map((option) => {
          const isActive = activeConsultationOption === option.id;
          const sentHere = sent?.planId === option.id ? sent : null;
          return (
            <motion.div
              key={option.id}
              initial={{ opacity: 0, y: 10 }}
              animate={{
                opacity: isActive ? 1 : 0,
                y: 0,
              }}
              transition={{ duration: 0.2 }}
              className={isActive ? "block" : "hidden"}
            >
              {/* Pricing content — no nested dark card, lives directly in glass parent */}
              <div className="space-y-1">
                <h3 className="text-lg font-bold text-white">{option.title}</h3>
                <p className="text-xs text-zinc-500">{option.description}</p>
              </div>

              <div className="flex items-end gap-2 my-5">
                <span className="text-5xl font-bold tracking-tight text-white">
                  {formatBuyerPrice(option.pricePaise)}
                </span>
                <span className="text-zinc-500 text-sm mb-1.5">
                  / session
                  {noteFor(option.pricePaise)
                    ? ` · ${noteFor(option.pricePaise)}`
                    : ""}
                </span>
              </div>

              {option.features && option.features.length > 0 && (
                <>
                  <div className="border-t border-white/[0.06] mb-4" />
                  <div className="space-y-2 mb-5">
                    <p className="text-xs text-zinc-500 font-medium uppercase tracking-wider">
                      Includes
                    </p>
                    <ul className="space-y-2">
                      {option.features.map((feature, index) => (
                        <li
                          key={`feature-${index}`}
                          className="text-zinc-200 flex items-center text-sm"
                        >
                          <CheckCircle2 className="w-4 h-4 mr-2.5 text-emerald-400 flex-shrink-0" />
                          {feature}
                        </li>
                      ))}
                    </ul>
                  </div>
                </>
              )}

              {/* Two CTAs: read first, or book now. The toggle stays a chooser
                and hands detail off to the plan page. */}
              <Button
                asChild
                variant="outline"
                className="w-full mb-3 bg-white/[0.05] border border-white/[0.12] text-zinc-200 hover:bg-white/[0.10] hover:text-white font-medium rounded-xl h-11 text-sm transition-all duration-200"
              >
                <Link
                  href={`/explore/programs/plans/consultations/${option.id}`}
                >
                  Open details
                </Link>
              </Button>

              <Button
                className="w-full bg-white text-zinc-900 hover:bg-zinc-100 font-semibold rounded-xl h-12 text-sm tracking-wide transition-all duration-200 hover:shadow-[0_0_20px_rgba(255,255,255,0.15)]"
                onClick={() => handleBookNowClick(option.id)}
              >
                Book Now
              </Button>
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
                <DialogContent className="flex max-h-[min(calc(100dvh-1.5rem),52rem)] w-[calc(100vw-1.5rem)] flex-col gap-0 overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 p-0 text-white shadow-2xl sm:max-w-[640px] sm:rounded-2xl md:max-w-[880px] lg:max-w-[960px] xl:max-w-[1050px]">
                  <DialogHeader className="shrink-0 border-b border-zinc-800 p-4 pr-12 text-left sm:p-6 sm:pr-14 lg:p-8 lg:pr-14">
                    <DialogTitle className="text-lg sm:text-xl lg:text-2xl font-semibold">
                      Book {option.title}
                    </DialogTitle>
                    <DialogDescription className="text-zinc-400 text-base">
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
                      <div className="dark shrink-0">
                        <BookingSteps
                          steps={BOOKING_STEPS}
                          current={shownStep}
                        />
                      </div>
                      <DialogBody>
                        {/* Kept mounted on Review so a time taken meanwhile is still dropped. */}
                        <div
                          className={cn(
                            "p-4 sm:p-6 lg:p-8",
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
                          />
                        )}
                      </DialogBody>
                      <ConsultationDialogFooter
                        step={shownStep}
                        hasPick={pick !== null}
                        hint={paused ? EXPERT_PAUSED_HINT : cta.hint}
                        confirmLabel={
                          isRequestingApproval ? "Submitting..." : cta.label
                        }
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
            </motion.div>
          );
        })}
      </div>
    </Tabs>
  );
}
