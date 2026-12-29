"use client";

import * as Sentry from "@sentry/nextjs";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CheckCircle, Loader2 } from "lucide-react";
import { z } from "zod";

import { SeatClashConfirm } from "@/components/booking/SeatClashConfirm";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import {
  SingleTimePicker,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { FREE_TRIAL_LABEL } from "@/lib/appointments/trial-labels";
import { useSession } from "@/lib/auth-client";
import { trialCreateBody } from "@/lib/booking/picked-time";
import {
  isExpectedRefusal,
  userMessageFrom,
} from "@/lib/errors/client-refusal";
import { ApiResponseError, requireJsonResponse } from "@/lib/fetch-helpers";
import { authHref, onboardingHref } from "@/lib/navigation/auth-return";
import { invalidateAvailability } from "@/lib/scheduling/use-availability-window";
import { formatDateTimeLabel } from "@/lib/time/display";
import { cn } from "@/utils/tailwind";
import { DIALOG_FOOTER, DIALOG_OUTLINE, DIALOG_PRIMARY } from "./dialog-theme";

const profileAnswerSchema = z.object({
  data: z.object({ id: z.string() }).nullish(),
});
const eligibilityAnswerSchema = z.object({
  data: z.object({
    isEligible: z.boolean(),
    reason: z.string().nullish(),
  }),
});
/** Whether this learner may book this plan's trial now, in the server's words when not. */
async function readEligibility(ids: {
  learnerProfileId: string;
  expertProfileId: string;
  mentorshipPlanId: string;
}) {
  const response = await fetch(
    `/api/trials/check-eligibility?${new URLSearchParams(ids).toString()}`,
  );
  return eligibilityAnswerSchema.parse(
    await requireJsonResponse(response, "Eligibility check failed"),
  ).data;
}

/** Back from onboarding: the trial step opens with the time that was picked. */
const trialLinkSchema = z.object({
  action: z.literal("trial"),
  plan: z.string().min(1),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
});

const createdAnswerSchema = z.object({
  checkoutUrl: z.string().nullish(),
});
const rateLimitedBodySchema = z.object({ retryAt: z.string().datetime() });

/** When a 429 lets the buyer try again: the body's `retryAt`, else `Retry-After`. */
function retryInstantOf(error: ApiResponseError): Date | null {
  const parsed = rateLimitedBodySchema.safeParse(error.body);
  if (parsed.success) return new Date(parsed.data.retryAt);
  return error.retryAfterMs === undefined
    ? null
    : new Date(Date.now() + error.retryAfterMs);
}

export interface MentorshipTrialStepProps {
  expertProfileId: string;
  expertName: string;
  mentorshipPlanId: string;
  planTitle: string;
  trialDurationMinutes: number;
  /** 0 is a free trial; anything above is charged. */
  trialPricePaise: number;
  /** The viewer's zone, which every time is drawn in. */
  zone: string;
  onBack: () => void;
  onDone: () => void;
}

/**
 * Step two of the mentorship dialog: pick the trial's time, add a note, and
 * book it. A free trial is confirmed at once; a paid one holds the time and
 * goes to checkout.
 */
export function MentorshipTrialStep({
  expertProfileId,
  expertName,
  mentorshipPlanId,
  planTitle,
  trialDurationMinutes,
  trialPricePaise,
  zone,
  onBack,
  onDone,
}: Readonly<MentorshipTrialStepProps>) {
  const isPaidTrial = trialPricePaise > 0;
  const { formatBuyerPriceLabel } = useBuyerPrice();
  const priceLabel = isPaidTrial
    ? formatBuyerPriceLabel(trialPricePaise)
    : FREE_TRIAL_LABEL;
  const { data: session } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [notes, setNotes] = useState("");
  const searchParams = useSearchParams();
  const [pick, setPick] = useState<SingleTimeValue | null>(() => {
    const link = trialLinkSchema.safeParse(
      Object.fromEntries(searchParams?.entries() ?? []),
    );
    return link.success && link.data.plan === mentorshipPlanId
      ? { startsAt: link.data.startsAt, endsAt: link.data.endsAt }
      : null;
  });
  // Set when the server answered that the learner holds a seat at the picked time.
  const [seatClash, setSeatClash] = useState<{ accepted: boolean } | null>(
    null,
  );
  const choose = (next: SingleTimeValue | null) => {
    setPick(next);
    setSeatClash(null);
  };
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSuccess, setIsSuccess] = useState(false);

  // Asked before a time is picked; if it can't be read, the booking itself answers.
  const ownLearnerProfileId = session?.user?.learnerProfileId;
  const { data: early } = useQuery({
    queryKey: [
      "trial-eligibility",
      ownLearnerProfileId,
      expertProfileId,
      mentorshipPlanId,
    ],
    queryFn: () =>
      readEligibility({
        learnerProfileId: ownLearnerProfileId ?? "",
        expertProfileId,
        mentorshipPlanId,
      }),
    enabled: Boolean(ownLearnerProfileId) && !isSuccess,
    retry: false,
  });
  const refusedReason = early && !early.isEligible ? early.reason : null;

  // Back on this expert with this plan's trial step open after sign-in or onboarding.
  const trialStepHref = (time?: SingleTimeValue) =>
    `${pathname}?${new URLSearchParams({
      action: "trial",
      plan: mentorshipPlanId,
      ...(time ? { startsAt: time.startsAt, endsAt: time.endsAt } : {}),
    }).toString()}`;
  const signInHref = authHref("signin", trialStepHref());

  const handleSubmit = async () => {
    if (!session?.user?.id) {
      router.push(signInHref);
      return;
    }
    if (!pick) {
      toast({ title: "Pick a time first", variant: "destructive" });
      return;
    }

    try {
      setIsSubmitting(true);
      // A 404 is the modelled "no learner profile yet" answer: the trial
      // request creates it, and with no profile there is no earlier trial.
      const profileResponse = await fetch(
        `/api/profiles/learner?userId=${session.user.id}`,
      );
      const learnerProfileId =
        profileResponse.status === 404
          ? undefined
          : (profileAnswerSchema.parse(
              await requireJsonResponse(
                profileResponse,
                "Profile lookup failed",
              ),
            ).data?.id ?? undefined);

      if (learnerProfileId) {
        const eligibility = await readEligibility({
          learnerProfileId,
          expertProfileId,
          mentorshipPlanId,
        });
        if (!eligibility.isEligible) {
          toast({
            title: "Not eligible",
            description:
              eligibility.reason ||
              "You are not eligible for a trial with this expert",
            variant: "destructive",
          });
          return;
        }
      }

      const response = await fetch("/api/trials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          trialCreateBody({
            learnerProfileId,
            expertProfileId,
            mentorshipPlanId,
            notes: notes.trim() || undefined,
            pick,
            acceptSeatClash: seatClash?.accepted ? true : undefined,
          }),
        ),
      });
      // A paid trial holds the time while the buyer pays: straight to checkout.
      const createdBody = createdAnswerSchema.safeParse(
        await requireJsonResponse(response, "Trial request failed"),
      );
      const checkoutUrl = createdBody.success
        ? createdBody.data.checkoutUrl
        : null;
      if (checkoutUrl) {
        router.push(checkoutUrl);
        return;
      }

      setIsSuccess(true);
      toast({
        title: "Trial booked",
        description: `Your trial with ${expertName} is confirmed. It's in your appointments.`,
      });
      void invalidateAvailability(queryClient, expertProfileId);
    } catch (error) {
      if (
        error instanceof ApiResponseError &&
        error.code === "SEAT_CLASH_UNCONFIRMED"
      ) {
        setSeatClash({ accepted: false });
        return;
      }
      if (
        error instanceof ApiResponseError &&
        error.code === "ONBOARDING_REQUIRED"
      ) {
        router.push(onboardingHref(trialStepHref(pick)));
        return;
      }
      console.warn("Trial request failed", error);
      // A modelled refusal is an answer, not a fault: it carries a sentence
      // written for the buyer and is not a Sentry event.
      const expected = isExpectedRefusal(error);
      // The time went while the buyer was choosing: drop it and re-read.
      if (
        error instanceof ApiResponseError &&
        (error.status === 409 || error.status === 423 || error.status === 400)
      ) {
        choose(null);
        void invalidateAvailability(queryClient, expertProfileId);
      }
      if (!expected) {
        Sentry.captureException(
          error instanceof Error ? error : new Error(String(error)),
          { tags: { subsystem: "client", flow: "trial-request" } },
        );
      }
      if (error instanceof ApiResponseError && error.status === 429) {
        const retryAt = retryInstantOf(error);
        toast({
          title: "Too many trial requests",
          description: retryAt
            ? `You can request another trial from ${formatDateTimeLabel(retryAt, { zone })}.`
            : "Please try again later.",
          variant: "destructive",
        });
        return;
      }
      toast({
        title: "Couldn't book the trial",
        description:
          expected && error instanceof ApiResponseError && error.code
            ? userMessageFrom(error)
            : "Please try again in a moment.",
        variant: "destructive",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isSuccess) {
    return (
      <div className="space-y-4 p-6 text-center sm:p-8">
        <CheckCircle
          aria-hidden="true"
          className="mx-auto h-12 w-12 text-page-deep"
        />
        <h3 className="font-headline text-2xl font-extrabold">Trial booked</h3>
        <p className="text-zinc-400">
          Your trial with {expertName} is confirmed. Find it in your
          appointments.
        </p>
        <button type="button" onClick={onDone} className={DIALOG_PRIMARY}>
          Done
        </button>
      </div>
    );
  }

  const submitLabel = isPaidTrial ? "Continue to payment" : "Book trial";

  return (
    <>
      <div className="space-y-5 p-4 sm:p-6">
        {/* The price is the first thing shown, so a paid trial never reads as free. */}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-2xl bg-page-soft p-4">
          <div className="min-w-0">
            <p className="break-words font-bold">{planTitle}</p>
            <p className="text-sm">{trialDurationMinutes} minute trial</p>
          </div>
          <span className="whitespace-nowrap font-headline text-2xl font-extrabold">
            {priceLabel}
          </span>
        </div>
        {refusedReason ? (
          <p
            role="status"
            className="rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3 text-sm"
          >
            {refusedReason}
          </p>
        ) : session?.user?.id ? (
          <>
            <SingleTimePicker
              expertId={expertProfileId}
              sessionMinutes={trialDurationMinutes}
              zone={zone}
              theme="dark"
              audience="buyer"
              purpose="request"
              settled={!isPaidTrial}
              learnerUserId={session.user.id}
              overOwnSeats
              value={pick}
              onChange={choose}
            />
            {seatClash && (
              <div
                role="alert"
                className="space-y-2 rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3 text-sm"
              >
                <p>You have a seat in a class or webinar during this time.</p>
                <SeatClashConfirm
                  checked={seatClash.accepted}
                  onChange={(accepted) => setSeatClash({ accepted })}
                />
              </div>
            )}
            <div className="space-y-2">
              <label htmlFor="trial-notes" className="font-semibold">
                Notes for your expert (optional)
              </label>
              <Textarea
                id="trial-notes"
                placeholder="Share your goals, questions, or topics you'd like to cover in the trial session..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="min-h-[96px]"
              />
            </div>
            <p className="rounded-r-xl border-l-4 border-page-deep bg-page-soft px-3.5 py-3 text-sm">
              {isPaidTrial
                ? `You pay ${priceLabel} next. The time is held for you while you pay, and confirmed as soon as the payment goes through.`
                : "Your trial is confirmed as soon as you book it."}
            </p>
          </>
        ) : (
          <div className="space-y-4 py-6 text-center">
            <p>Sign in to pick a time for a trial with {expertName}.</p>
            <Link href={signInHref} prefetch className={DIALOG_PRIMARY}>
              Sign in to continue
            </Link>
          </div>
        )}
      </div>
      <div className={cn(DIALOG_FOOTER, "sm:justify-between")}>
        <button
          type="button"
          onClick={onBack}
          disabled={isSubmitting}
          className={DIALOG_OUTLINE}
        >
          Back
        </button>
        {session?.user?.id && !refusedReason && (
          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={isSubmitting || !pick || seatClash?.accepted === false}
            className={DIALOG_PRIMARY}
          >
            {isSubmitting ? (
              <>
                <Loader2
                  aria-hidden="true"
                  className="h-4 w-4 animate-spin motion-reduce:animate-none"
                />
                Booking...
              </>
            ) : (
              submitLabel
            )}
          </button>
        )}
      </div>
    </>
  );
}
