"use client";

import * as Sentry from "@sentry/nextjs";
import { BookingSteps } from "@/components/booking/BookingSteps";
import { BookingSummary } from "@/components/booking/BookingSummary";
import { planDurationText } from "@/lib/offerings/plan-length-copy";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { PlanPicker } from "./PlanPicker";
import { mentorshipKeyFacts } from "@/lib/explore/plan-facts";
import { useSession } from "@/lib/auth-client";
import {
  BOOKING_BLOCK_COPY,
  bookingBlockFor,
  readTrialEligibility,
} from "./booking-access";
import { formatInViewerZone, zoneDisplayLabel } from "@/lib/time/viewer-zone";
import { useState, useMemo, useEffect, useCallback } from "react";
import { PricingOption } from "../defaults";
import { useToast } from "@/hooks/use-toast";
import { firstCycleWindow, lastInstantBefore } from "@/lib/booking/entitlement";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { MonthGrid } from "@/components/scheduling/MonthGrid";
import {
  calendarDateKey,
  calendarDayOf,
  dayRangeBounds,
} from "@/lib/time/grid-zone";
import { MentorshipTrialStep } from "./MentorshipTrialStep";
import { usePlanFeasibility } from "@/hooks/use-plan-feasibility";
import { planRoomWarning, planStartNotice } from "@/schemas/plan-feasibility";
import { usePlanBuyBlocked } from "../hooks/usePlanBuyBlocked";
import { OUTLINE, PRIMARY } from "@/components/explore/details/styles";
import { REFUND_POLICY_COPY } from "@/lib/payments/operations/refund-policy-copy";
import { cn } from "@/utils/tailwind";
import {
  DIALOG_BOX,
  DIALOG_FOOTER,
  DIALOG_OUTLINE,
  DIALOG_PRIMARY,
  DIALOG_THEME,
  DIALOG_TITLE,
} from "./dialog-theme";

interface MentorshipContentItem {
  id?: string;
  title: string;
  description?: string | null;
  order?: number;
  hoursAllotted?: number | null;
  contentType?: string | null;
  sectionLabel?: string | null;
  outcomes?: string[];
}

interface MentorshipPlanDetails {
  id: string;
  title: string;
  subtitle?: string | null;
  durationInMonths: number;
  trialEnabled?: boolean;
  trialDurationMinutes?: number | null;
  // #780 result extension already made this a number in paise by the time it
  // crosses the RSC boundary; the fetcher `include`s it, it was simply never
  // declared here and so never rendered (#1167).
  trialPricePaise?: number | null;
  mentorshipContents?: MentorshipContentItem[] | null;
  targetAudience?: string[];
  whatsIncluded?: string[];
  faqs?: { id?: string; question: string; answer: string }[];
}

interface ExpertDetailsForMentorship {
  id: string;
  /** Server-derived: the expert's limit on live plan clients is reached. */
  planClientsFull?: boolean;
  mentorshipPlans?: MentorshipPlanDetails[];
  user?: {
    name?: string | null;
  };
}

interface MentorshipPricingToggleProps {
  mentorshipOptions: PricingOption[];
  /** The plan the page has selected; an id not in `mentorshipOptions` reads as the first. */
  selectedPlanId: string;
  onSelectPlanId: (planId: string) => void;
  expertDetails: ExpertDetailsForMentorship;
  handleMentorshipBooking: (
    option: PricingOption,
    schedulingPeriod: { startDate: Date; endDate: Date },
  ) => void;
  /** The viewer's zone, for trial times. */
  timezone: string;
  /** The expert's scheduling zone: a plan's start and weeks are its calendar days. */
  planZone: string;
  autoOpenTrial?: boolean;
}

/** The dialog's steps: a start date, then either the plan's review or a trial's time. */
type MentorshipStep = "start" | "trial" | "review";

function stepsFor(step: MentorshipStep): readonly string[] {
  return step === "trial"
    ? ["Start date", "Trial time"]
    : ["Start date", "Review"];
}

function FirstCycleSummary({
  firstCycle,
  option,
  timezone,
}: Readonly<{
  firstCycle: { start: Date; end: Date };
  option: PricingOption;
  timezone: string;
}>) {
  const perCycle = option.sessionsPerWeek ?? 1;
  return (
    <>
      <p className="font-medium text-foreground">
        First cycle:{" "}
        {formatInViewerZone(firstCycle.start, timezone, "MMM dd, yyyy")} →{" "}
        {formatInViewerZone(
          lastInstantBefore(firstCycle.end),
          timezone,
          "MMM dd, yyyy",
        )}
      </p>
      <p>
        {perCycle} session{perCycle === 1 ? "" : "s"} per cycle ·{" "}
        {option.totalSessions ?? "—"} in the plan
      </p>
      <p>
        Dates are in the expert&apos;s time zone,{" "}
        {zoneDisplayLabel(new Date(), timezone)}
      </p>
    </>
  );
}

/** The plan, its price and its first cycle, then checkout. */
function MentorshipReviewStep({
  option,
  firstCycle,
  timezone,
  invalidMessage,
  room,
  laterStart,
  checkoutDisabled,
  onBack,
  onCheckout,
}: Readonly<{
  option: PricingOption;
  firstCycle: { start: Date; end: Date } | null;
  timezone: string;
  invalidMessage?: string;
  /** Why the plan is not sold now, or what the expert's open hours can hold, when that is not the whole plan. */
  room: string | null;
  /** Says the start the plan gets instead, when the week picked has no free time. */
  laterStart: string | null;
  checkoutDisabled: boolean;
  onBack: () => void;
  onCheckout: () => void;
}>) {
  const { formatBuyerPrice, noteFor } = useBuyerPrice();
  const note = noteFor(option.pricePaise);
  const length = planDurationText(option);
  return (
    <>
      <DialogBody className="space-y-4 p-4 sm:p-6">
        <BookingSummary
          title={option.title}
          price={formatBuyerPrice(option.pricePaise)}
          unit={note ? `for ${length} · ${note}` : `for ${length}`}
        >
          {firstCycle ? (
            <FirstCycleSummary
              firstCycle={firstCycle}
              option={option}
              timezone={timezone}
            />
          ) : (
            <p>{invalidMessage}</p>
          )}
          <p>No booking fee. The total is shown before you pay.</p>
        </BookingSummary>
        {(laterStart || room) && (
          <output className="block space-y-1.5 rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3 text-sm">
            {laterStart && <p className="font-semibold">{laterStart}</p>}
            {room && <p>{room}</p>}
          </output>
        )}
        <div className="rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3 text-sm">
          <p className="font-bold">If you stop</p>
          <p>
            Sessions not yet scheduled are refunded in full, and sessions
            already held are not refunded. Scheduled sessions follow the notice
            you give:
          </p>
          <ul className="mt-1">
            {REFUND_POLICY_COPY.consultationTiers.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p className="mt-1">{REFUND_POLICY_COPY.orgNote}</p>
        </div>
      </DialogBody>
      <div className={DIALOG_FOOTER}>
        <button
          type="button"
          onClick={onBack}
          className={cn(DIALOG_OUTLINE, "w-full sm:w-auto")}
        >
          Back
        </button>
        <button
          type="button"
          onClick={onCheckout}
          disabled={checkoutDisabled}
          className={cn(DIALOG_PRIMARY, "w-full sm:w-auto")}
        >
          Continue to Checkout
        </button>
      </div>
    </>
  );
}

export default function MentorshipPricingToggle({
  mentorshipOptions,
  selectedPlanId,
  onSelectPlanId,
  handleMentorshipBooking,
  timezone,
  planZone,
  expertDetails,
  autoOpenTrial,
}: Readonly<MentorshipPricingToggleProps>) {
  const { data: session } = useSession();
  const buyBlocked = usePlanBuyBlocked(
    expertDetails.id,
    expertDetails.planClientsFull === true,
    session?.user?.id,
  );
  const { toast } = useToast();
  const { formatBuyerPrice, formatBuyerPriceLabel, noteFor } = useBuyerPrice();
  // The active plan is tracked by id so plans that share a duration (e.g. two
  // 3-month mentorships) remain independently selectable and bookable. Back
  // from sign-in on the trial step (?action=trial&plan=…) the page selects that plan.
  const activeMentorshipOption = mentorshipOptions.some(
    (opt) => opt.id === selectedPlanId,
  )
    ? selectedPlanId
    : (mentorshipOptions[0]?.id ?? "");
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [step, setStep] = useState<MentorshipStep>("start");
  const [schedulingStartDate, setSchedulingStartDate] = useState<Date | null>(
    null,
  );
  const [startMonth, setStartMonth] = useState<Date | null>(null);
  const [trialEligibility, setTrialEligibility] = useState<{
    isEligible: boolean;
    reason?: string;
    isLoading: boolean;
  }>({ isEligible: true, isLoading: false });

  const selectedOption = useMemo(() => {
    return mentorshipOptions.find((opt) => opt.id === activeMentorshipOption);
  }, [activeMentorshipOption, mentorshipOptions]);

  // Find the mentorship plan for the current selection by id (not duration)
  // so duplicate-duration plans resolve to the exact one the user selected.
  const selectedPlanDetails = useMemo(() => {
    if (!selectedOption?.id) return null;
    return expertDetails?.mentorshipPlans?.find(
      (p: MentorshipPlanDetails) => p.id === selectedOption.id,
    );
  }, [selectedOption, expertDetails]);

  // The trial button names the trial's price.
  const trialPaise = selectedPlanDetails?.trialPricePaise ?? 0;
  const trialCtaPrice =
    trialPaise > 0 ? formatBuyerPriceLabel(trialPaise) : "Free";

  // Check trial eligibility when plan changes
  useEffect(() => {
    const checkEligibility = async () => {
      if (
        !session?.user?.id ||
        !selectedPlanDetails?.id ||
        !selectedPlanDetails?.trialEnabled
      ) {
        return;
      }

      setTrialEligibility((prev) => ({ ...prev, isLoading: true }));

      try {
        const eligibility = await readTrialEligibility(fetch, {
          userId: session.user.id,
          expertProfileId: expertDetails.id,
          mentorshipPlanId: selectedPlanDetails.id,
        });
        setTrialEligibility({ ...eligibility, isLoading: false });
      } catch (error) {
        Sentry.captureException(
          error instanceof Error ? error : new Error(String(error)),
          { tags: { subsystem: "client" } },
        );
        console.error("Error checking trial eligibility:", error);
        setTrialEligibility({ isEligible: true, isLoading: false });
      }
    };

    void checkEligibility();
  }, [
    session?.user?.id,
    selectedPlanDetails?.id,
    selectedPlanDetails?.trialEnabled,
    expertDetails.id,
  ]);

  const trialOpen =
    selectedPlanDetails?.trialEnabled === true &&
    trialEligibility.isEligible &&
    !trialEligibility.isLoading;
  const openTrialStep = useCallback(() => {
    setStep("trial");
    setIsDialogOpen(true);
  }, []);

  // ?action=trial opens the mentorship dialog on its trial step, once.
  const [autoTrialHandled, setAutoTrialHandled] = useState(false);
  useEffect(() => {
    if (!autoOpenTrial || !trialOpen || autoTrialHandled) return;
    setAutoTrialHandled(true);
    openTrialStep();
  }, [autoOpenTrial, trialOpen, autoTrialHandled, openTrialStep]);

  // #1766 — the buyer picks a START only; the window is the first cycle and
  // the server derives it again in the expert's zone. The picked day is a
  // day of that zone, so the dates here are the ones checkout prints.
  const pickedStart = useMemo(
    () =>
      schedulingStartDate
        ? dayRangeBounds(schedulingStartDate, schedulingStartDate, planZone)
            .start
        : null,
    [schedulingStartDate, planZone],
  );

  // The start and the room checkout will hold this buyer to, told before they go there.
  const feasibility = usePlanFeasibility(
    selectedOption?.id ?? "",
    pickedStart?.toISOString() ?? null,
    { enabled: step === "review" && Boolean(session?.user?.id) },
  );
  // A full first week moves the start, on the review step where it is read.
  const nextStart =
    step === "review" ? (feasibility?.nextStartsAt ?? null) : null;
  const firstCycle = useMemo(() => {
    if (!pickedStart || !selectedOption) return null;
    return firstCycleWindow(
      {
        sessionsPerWeek: selectedOption.sessionsPerWeek ?? 1,
        durationInMonths: selectedOption.durationInMonths ?? 1,
      },
      nextStart ? new Date(nextStart) : pickedStart,
      planZone,
    );
  }, [pickedStart, nextStart, selectedOption, planZone]);
  const noFreeTime = feasibility?.noFreeTime ?? null;
  const roomWarning =
    feasibility && selectedOption && !noFreeTime
      ? planRoomWarning(feasibility, {
          totalSessions: selectedOption.totalSessions ?? feasibility.needed,
          sessionMinutes: Math.round(
            (selectedOption.sessionDurationInHours ?? 1) * 60,
          ),
          buyerPays: selectedOption.pricePaise > 0,
        })
      : null;

  // Today in the expert's zone; the past is never offered.
  const today = calendarDayOf(new Date(), planZone);
  const todayKey = calendarDateKey(today);
  const validation = useMemo((): { valid: boolean; message?: string } => {
    if (!schedulingStartDate) {
      return { valid: false, message: "Please pick a start date" };
    }
    if (calendarDateKey(schedulingStartDate) < todayKey) {
      return { valid: false, message: "Start date cannot be in the past" };
    }
    return { valid: true };
  }, [schedulingStartDate, todayKey]);

  const handleChoosePlan = () => {
    setSchedulingStartDate(today);
    setStartMonth(null);
    setStep("start");
    setIsDialogOpen(true);
  };

  const handleContinueToCheckout = () => {
    if (
      !validation.valid ||
      !schedulingStartDate ||
      !firstCycle ||
      !selectedOption
    ) {
      toast({
        title: "Invalid start date",
        description: validation.message || "Please pick a valid start date",
        variant: "destructive",
      });
      return;
    }

    // The end travels for the checkout URL's shape only; the server ignores it.
    handleMentorshipBooking(selectedOption, {
      startDate: firstCycle.start,
      endDate: firstCycle.end,
    });

    setIsDialogOpen(false);
  };

  if (mentorshipOptions.length === 0) {
    return (
      <div className="w-full py-6 text-zinc-600">
        <p>No mentorship plans available at the moment.</p>
      </div>
    );
  }

  const picker = (
    <PlanPicker
      label="Mentorship plan"
      choices={mentorshipOptions.map((option) => ({
        id: option.id,
        name: option.title,
        length: planDurationText(option),
        pricePaise: option.pricePaise,
      }))}
      value={activeMentorshipOption}
      onChange={onSelectPlanId}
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

  const dialogTitle = {
    start: "When do you want to start?",
    trial: `Book a trial with ${expertDetails?.user?.name || "this expert"}`,
    review: "Review your mentorship",
  }[step];

  return (
    <div className="w-full">
      {picker}

      <div>
        {mentorshipOptions.map((option) => {
          const isActive = activeMentorshipOption === option.id;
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
                for {planDurationText(option)}
                {noteFor(option.pricePaise)
                  ? ` · ${noteFor(option.pricePaise)}`
                  : ""}
              </p>
              <p className="text-sm text-zinc-600">
                {mentorshipKeyFacts({
                  totalSessions: option.totalSessions ?? 0,
                  sessionsPerWeek: option.sessionsPerWeek ?? 1,
                  sessionDurationInHours: option.sessionDurationInHours ?? 1,
                })}
              </p>

              <button
                type="button"
                className={cn(PRIMARY, "mt-3 w-full")}
                onClick={handleChoosePlan}
                disabled={buyBlocked}
              >
                {buyBlocked ? "Fully booked" : "Start mentorship"}
              </button>
              {buyBlocked && (
                <p className="mt-2 text-sm">
                  This expert isn&apos;t taking new mentorship clients right
                  now.
                </p>
              )}

              {selectedPlanDetails?.trialEnabled && (
                <button
                  type="button"
                  className={cn(OUTLINE, "mt-3 w-full")}
                  disabled={
                    !trialEligibility.isEligible || trialEligibility.isLoading
                  }
                  onClick={() => {
                    if (!trialEligibility.isEligible) {
                      toast({
                        title: "Not Eligible",
                        description:
                          trialEligibility.reason ||
                          "You have already requested a trial with this expert",
                        variant: "destructive",
                      });
                      return;
                    }
                    openTrialStep();
                  }}
                >
                  {trialEligibility.isLoading
                    ? "Checking eligibility..."
                    : trialEligibility.isEligible
                      ? `Book trial (${trialCtaPrice}, ${selectedPlanDetails.trialDurationMinutes ?? 0} min)`
                      : "Trial already requested"}
                </button>
              )}

              <p className="mt-2 text-sm">
                No booking fee. The total is shown before you pay.
              </p>
            </div>
          );
        })}
      </div>

      {/* The mentorship dialog: choose a start, then review the plan or book a trial. */}
      <Dialog
        open={isDialogOpen}
        onOpenChange={(open) => {
          setIsDialogOpen(open);
          if (!open) setStep("start");
        }}
      >
        {/* Same shell as the consultation booking dialog: centred, inside a
            gutter, header and button fixed, only the middle scrolls. */}
        <DialogContent
          style={DIALOG_THEME.style}
          className={cn(
            DIALOG_BOX,
            DIALOG_THEME.className,
            step === "trial"
              ? "sm:max-w-[640px] md:max-w-[880px] lg:max-w-[960px]"
              : "sm:max-w-[550px] lg:max-w-[650px]",
          )}
        >
          <DialogHeader className="shrink-0 border-b-[1.5px] border-page-line p-4 pr-16 text-left sm:p-6 sm:pr-16">
            <DialogTitle className={DIALOG_TITLE}>{dialogTitle}</DialogTitle>
            <DialogDescription className="text-base text-zinc-400">
              {step === "trial"
                ? `Pick a time for a ${selectedPlanDetails?.trialDurationMinutes ?? 0}-minute trial. It doesn’t start the mentorship.`
                : "Your expert schedules one cycle at a time; the first cycle starts on the date you pick."}
            </DialogDescription>
          </DialogHeader>
          <div className="shrink-0">
            <BookingSteps
              steps={stepsFor(step)}
              current={step === "start" ? 0 : 1}
            />
          </div>

          {step === "trial" && selectedPlanDetails && (
            <DialogBody className="flex min-h-0 flex-col p-0">
              <MentorshipTrialStep
                expertProfileId={expertDetails?.id || ""}
                expertName={expertDetails?.user?.name || "this expert"}
                mentorshipPlanId={selectedPlanDetails.id}
                planTitle={selectedPlanDetails.title}
                trialDurationMinutes={
                  selectedPlanDetails.trialDurationMinutes ?? 0
                }
                trialPricePaise={selectedPlanDetails.trialPricePaise ?? 0}
                zone={timezone}
                onBack={() => setStep("start")}
                onDone={() => {
                  setIsDialogOpen(false);
                  setStep("start");
                }}
              />
            </DialogBody>
          )}

          {step === "start" && (
            <>
              <DialogBody className="space-y-5 p-4 sm:p-6">
                <div className="rounded-2xl border-[1.5px] border-page-line p-3 sm:p-5">
                  <MonthGrid
                    month={
                      startMonth ??
                      new Date(
                        (schedulingStartDate ?? today).getFullYear(),
                        (schedulingStartDate ?? today).getMonth(),
                        1,
                        12,
                      )
                    }
                    onMonthChange={(month) =>
                      setStartMonth(
                        new Date(month.getFullYear(), month.getMonth(), 1, 12),
                      )
                    }
                    selectedKey={
                      schedulingStartDate
                        ? calendarDateKey(schedulingStartDate)
                        : null
                    }
                    onSelect={setSchedulingStartDate}
                    today={today}
                    isDisabled={(day) => calendarDateKey(day) < todayKey}
                    canGoBack={
                      calendarDateKey(
                        startMonth ?? schedulingStartDate ?? today,
                      ).slice(0, 7) > todayKey.slice(0, 7)
                    }
                    canGoForward
                    theme="dark"
                  />
                </div>

                {/* First-cycle summary */}
                {schedulingStartDate && firstCycle && selectedOption && (
                  <div className="rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3">
                    <p className="text-sm text-zinc-400">First cycle:</p>
                    <p className="text-lg font-bold">
                      {formatInViewerZone(
                        firstCycle.start,
                        planZone,
                        "MMM dd, yyyy",
                      )}{" "}
                      →{" "}
                      {formatInViewerZone(
                        lastInstantBefore(firstCycle.end),
                        planZone,
                        "MMM dd, yyyy",
                      )}
                    </p>
                    <p className="text-sm text-zinc-400">
                      {selectedOption.sessionsPerWeek ?? 1} session
                      {(selectedOption.sessionsPerWeek ?? 1) === 1
                        ? ""
                        : "s"}{" "}
                      per cycle · {selectedOption.totalSessions ?? "—"} in the
                      plan
                    </p>
                  </div>
                )}

                {!validation.valid && validation.message && (
                  <p role="alert" className="font-semibold text-red-400">
                    {validation.message}
                  </p>
                )}

                <p className="text-sm text-zinc-400">
                  Dates are in the expert&apos;s time zone,{" "}
                  {zoneDisplayLabel(new Date(), planZone)}
                </p>
              </DialogBody>

              <div className={DIALOG_FOOTER}>
                {trialOpen && (
                  <button
                    type="button"
                    onClick={() => setStep("trial")}
                    className={cn(DIALOG_OUTLINE, "w-full sm:w-auto")}
                  >
                    Book trial ({trialCtaPrice})
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setStep("review")}
                  disabled={!validation.valid || buyBlocked}
                  className={cn(DIALOG_PRIMARY, "w-full sm:w-auto")}
                >
                  Next
                </button>
              </div>
            </>
          )}

          {step === "review" && selectedOption && (
            <MentorshipReviewStep
              option={selectedOption}
              firstCycle={firstCycle}
              timezone={planZone}
              invalidMessage={validation.message}
              room={noFreeTime ?? roomWarning}
              laterStart={
                nextStart ? planStartNotice(nextStart, planZone) : null
              }
              checkoutDisabled={
                !validation.valid || buyBlocked || noFreeTime !== null
              }
              onBack={() => setStep("start")}
              onCheckout={handleContinueToCheckout}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
