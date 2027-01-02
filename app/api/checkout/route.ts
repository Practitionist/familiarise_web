import { readJsonBody } from "@/lib/api/parse";
import * as Sentry from "@sentry/nextjs";
import { checkoutSchema, type CheckoutRequest } from "@/schemas/checkout";
import { handleCheckout } from "@/lib/payments/checkout";
import {
  classifyError,
  logClassifiedError,
  isBusinessRefusal,
  ErrorTypes,
  withErrorReference,
} from "@/lib/errors/classification/payment-error-classification";
import { reportSentryError } from "@/lib/observability/report";
import { NextRequest, NextResponse } from "next/server";
import { requireApiAuth } from "@/lib/auth-helpers";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import {
  EventCheckoutLockUnavailableError,
  BookingLockUnavailableError,
  EventCheckoutBusyError,
  LearnerBookingBusyError,
  EventFullError,
} from "@/utils/appointmentlock";
import { WalletFrozenError } from "@/lib/payments/wallet-freeze";
import { WalletInsufficientFundsError } from "@/lib/api/organizations/wallet";
import { DomainVerificationRequiredError } from "@/lib/enterprise/governance";
import { checkoutLimiter, applyRateLimit } from "@/lib/rate-limit";
import { z, ZodError } from "zod";
import {
  checkoutRequestFingerprint,
  replayByIdempotencyKey,
} from "@/lib/payments/operations/checkout-replay";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import {
  isDeadlock,
  isExclusionViolation,
  isQueryReadTimeout,
  isTransactionExpired,
  isTransactionStartTimeout,
  isWriteConflict,
} from "@/lib/db/pg-errors";
import {
  EXPERT_VIA_COOKIE,
  parseViaToken,
} from "@/lib/referrals/attribution-token-shape";
import {
  BookingRuleError,
  NoFreeTimeError,
  PlanStartMovedError,
  RoomUnconfirmedError,
  SlotTakenError,
} from "@/lib/booking/booking-rule-error";
import { DiscountExhaustedError } from "@/lib/payments/pricing/discount-exhausted-error";
import { DiscountPriceChangedError } from "@/lib/payments/pricing/discount-price-changed-error";
import { tellExpertNoFreeTime } from "@/lib/booking/no-free-time-notice";
import prisma from "@/lib/prisma";
import { acceptRoomOnResume } from "@/lib/payments/checkout/mentorship-demand";
import { releaseSupersededHolds } from "@/lib/payments/checkout/order-reuse";
import {
  checkoutDeadline,
  CheckoutDeadlineError,
  stageTxOptions,
} from "@/lib/payments/checkout/request-deadline";

/** Contention refusals per reason; their share of checkout attempts is the slot-reservation trigger. */
function countCheckoutConflict(reason: string): void {
  Sentry.metrics.count("checkout.conflict", 1, { attributes: { reason } });
}

/** A transient refusal raised before anything committed: nothing was charged and the same key may retry. */
function notChargedRetryAnswer(
  errorType: string,
  status: number,
  retryAfter: number,
): NextResponse {
  return NextResponse.json(
    {
      error:
        "The booking system is briefly busy and your card was not charged. Please try again in a moment.",
      errorType,
      retryAfter,
      yourCardWasNotCharged: true,
      timestamp: new Date().toISOString(),
    },
    { status },
  );
}

/** A back-office account never buys: the operator tools expect no payment of its own. */
function backofficeRefusal(): NextResponse {
  return NextResponse.json(
    {
      error:
        "Back-office accounts can't book. Sign in with a personal account to book. You have not been charged.",
      errorType: ErrorTypes.BOOKING_RULE,
      code: "PERSONAL_ACCOUNT_REQUIRED",
      yourCardWasNotCharged: true,
      timestamp: new Date().toISOString(),
    },
    { status: 403 },
  );
}

/** A 1:1 time another buyer holds: the pre-check refusal or the overlap constraint at insert. */
function isSlotTaken(error: unknown): boolean {
  return isExclusionViolation(error) || error instanceof SlotTakenError;
}

/** What a refused checkout's log line names: never the buyer. */
type Asked = Partial<
  Pick<CheckoutRequest, "appointmentType" | "planId" | "eventId" | "startsAt">
>;

const refusalSchema = z.object({
  code: z.string().optional(),
  errorType: z.string().optional(),
});

/** One line per checkout refused for a conflict or an outage, whichever branch answered it. */
async function logRefusedCheckout(
  answer: NextResponse,
  asked: Asked,
): Promise<void> {
  if (answer.status !== 409 && answer.status !== 503) return;
  const body = refusalSchema.safeParse(
    await answer
      .clone()
      .json()
      .catch(() => null),
  );
  console.warn(
    JSON.stringify({
      event: "checkout_refused",
      status: answer.status,
      code: body.data?.code ?? body.data?.errorType,
      ...asked,
      timestamp: new Date().toISOString(),
    }),
  );
}

export async function POST(req: NextRequest) {
  const asked: Asked = {};
  const answer = await answerCheckout(req, asked);
  await logRefusedCheckout(answer, asked);
  return answer;
}

async function answerCheckout(
  req: NextRequest,
  asked: Asked,
): Promise<NextResponse> {
  const deadline = checkoutDeadline();
  // #828 — hoisted so the P2002 catch can replay without re-reading the
  // (already consumed) request body.
  let replayUserId: string | undefined;
  let replayKey: string | undefined;
  let replayFingerprint: string | undefined;
  let replayShownTotal: number | undefined;
  try {
    const authResult = await requireApiAuth({
      expectUser: true,
      onboarded: true,
    });
    if (authResult.error) return authResult.error;
    const session = authResult.session!;
    // The session is read from the user's row on every request, so this is the role as it stands now.
    if (isBackofficeRole(session.user.role)) return backofficeRefusal();
    replayUserId = session.user.id;

    // Rate limit: 5 checkouts per minute per user
    const rl = await applyRateLimit(checkoutLimiter, session.user.id);
    if (rl) return rl;

    // Validate request body
    const read = await readJsonBody(req);
    if (read.error) return read.error;
    const body = read.body;
    const input = checkoutSchema.parse(body);
    const { appointmentType, planId, eventId, startsAt } = input;
    Object.assign(asked, { appointmentType, planId, eventId, startsAt });
    if (!input.clientIdempotencyKey) {
      return NextResponse.json(
        {
          error:
            "This page is out of date. Refresh it and try again. You have not been charged.",
          errorType: "IDEMPOTENCY_KEY_REQUIRED",
          yourCardWasNotCharged: true,
          timestamp: new Date().toISOString(),
        },
        { status: 400 },
      );
    }
    const validatedData: CheckoutRequest = {
      ...input,
      clientIdempotencyKey: input.clientIdempotencyKey,
    };

    // Only allow mock payments in development — prevent client-side bypass in production
    const isMockPayment =
      body.isMockPayment === true && process.env.NODE_ENV === "development";

    // #828 — fast-path replay: a double-click / network retry / second tab
    // with the same key gets the original attempt's response, never a second
    // Payment + tentative slots + gateway order.
    replayFingerprint = checkoutRequestFingerprint(validatedData);
    // The key may name a paid checkout, so a failed lookup is a fault, never a not-charged answer.
    const fingerprint = replayFingerprint;
    const lookUpKey = () =>
      replayByIdempotencyKey(
        session.user.id,
        validatedData.clientIdempotencyKey,
        fingerprint,
        validatedData.shownTotalPaise,
        // The hours may have gone, or the plan changed, since this order was made; a refusal leaves the order as it is.
        (mentorshipId) =>
          acceptRoomOnResume(prisma, {
            data: validatedData,
            userId: session.user.id,
            mentorshipId,
          }),
      ).catch((cause: unknown) => {
        // A refusal is the answer; only a fault is a failed lookup.
        if (isBusinessRefusal(cause)) throw cause;
        throw new Error("Checkout replay lookup failed", { cause });
      });
    const replay = await lookUpKey();
    if (replay instanceof NextResponse) return replay;
    if (replay) {
      if (replay.newAttempt === "order_never_created") {
        // Its seat still counts as taken, on a full event against its own buyer. The seat's
        // payment row is written again in place, so this key goes on naming it.
        const { released } = await releaseSupersededHolds({
          paymentIds: [replay.paymentId],
          paymentIntents: [replay.paymentIntent],
          userId: session.user.id,
          txOptions: stageTxOptions(deadline, "the dead seat's release"),
        });
        // Another retry took the seat over first: its attempt is the one to answer with.
        if (released === 0) {
          const current = await lookUpKey();
          if (current instanceof NextResponse) return current;
        }
      } else {
        // A changed price input is a new attempt; order reuse retires the stale order.
        // Random v4, not newId(): an idempotency key.
        validatedData.clientIdempotencyKey = globalThis.crypto.randomUUID();
      }
      // A body that names no total is held to the last one this key charged.
      validatedData.shownTotalPaise ??= replay.lastTotalPaise;
      // Our own page changes its key with its inputs, so `inputs_changed` counts faulty clients.
      console.warn(
        JSON.stringify({
          event: "checkout_key_reused_for_new_attempt",
          reason: replay.newAttempt,
          timestamp: new Date().toISOString(),
        }),
      );
    }
    replayKey = validatedData.clientIdempotencyKey;
    replayShownTotal = validatedData.shownTotalPaise;

    // Unified checkout flow: Create payment first, then appointment via webhook
    // Supports both real and mock payments via isMockPayment flag
    //
    // #1846 — the checkout core, as a span. This is the most expensive
    // operation in the product (price derivation, seat hold, a gateway order
    // mint and a payment write) and it was unmeasurable: the repo emits no
    // metrics at all, so the only evidence of a checkout slowdown was the
    // client seeing a slow response. `Sentry.startSpan` is the same idiom
    // lib/payments/core/razorpay.ts already uses for the inner gateway call, so
    // the two nest in one trace — the outer span shows the total, the inner one
    // shows how much of it was Razorpay. No new dependency and no exporter.
    const result = await Sentry.startSpan(
      { op: "booking.checkout", name: "checkout.handle" },
      (span) =>
        handleCheckout(
          validatedData,
          session.user.id,
          isMockPayment,
          {
            viaToken: parseViaToken(req.cookies.get(EXPERT_VIA_COOKIE)?.value),
          },
          deadline,
        ).then((value) => {
          span?.setAttribute("gateway", validatedData.paymentGateway);
          return value;
        }),
    );
    if (!result.success) {
      return NextResponse.json(result, { status: 400 });
    }

    // #1861 P4b — gateway order id only; handleCheckout's return shape has
    // no top-level appointmentId or internal Payment.id to tag (both are
    // resolved deeper in the pipeline, not surfaced to this route), so this
    // reads defensively with `in` rather than assuming a field on every
    // branch. Read-only: never affects the response.
    const gatewayOrderId =
      ("orderId" in result &&
        typeof result.orderId === "string" &&
        result.orderId) ||
      ("paymentIntent" in result &&
        result.paymentIntent &&
        typeof result.paymentIntent === "object" &&
        "id" in result.paymentIntent &&
        typeof result.paymentIntent.id === "string" &&
        result.paymentIntent.id) ||
      undefined;
    if (gatewayOrderId) {
      Sentry.getCurrentScope().setTag("gatewayOrderId", gatewayOrderId);
    }

    return NextResponse.json(result);
  } catch (error) {
    // #828 — two concurrent identical requests can both miss the replay
    // lookup; the loser's Payment.create dies on the unique key. Replay the
    // winner's response instead of surfacing a 500.
    if (
      isUniqueViolationOn(error, "clientIdempotencyKey") &&
      replayUserId &&
      replayKey &&
      replayFingerprint
    ) {
      const replay = await replayByIdempotencyKey(
        replayUserId,
        replayKey,
        replayFingerprint,
        replayShownTotal,
      );
      if (replay instanceof NextResponse) return replay;
    }
    // A same-key double submit is answered with the first attempt's replay,
    // never as a taken time or a busy account.
    if (
      replayUserId &&
      replayKey &&
      replayFingerprint &&
      (isSlotTaken(error) ||
        error instanceof EventCheckoutBusyError ||
        error instanceof LearnerBookingBusyError)
    ) {
      const replay = await replayByIdempotencyKey(
        replayUserId,
        replayKey,
        replayFingerprint,
        replayShownTotal,
      );
      if (replay instanceof NextResponse) return replay;
    }
    // ZodError from the request schemas — the first issue's message and field
    if (error instanceof ZodError) {
      const firstIssue = error.issues[0];
      const firstMessage = firstIssue?.message ?? "Invalid request";
      const lowerMsg = firstMessage.toLowerCase();
      // #1583 E-P1-03 — a typed slot refusal (grid / lead time) rides
      // `params.code` from the schema; the message heuristics stay for the rest.
      const typedCode =
        firstIssue?.code === "custom" && firstIssue.params?.code
          ? String(firstIssue.params.code)
          : null;
      const isAvailability =
        typedCode !== null ||
        lowerMsg.includes("slot") ||
        lowerMsg.includes("passed") ||
        lowerMsg.includes("too soon") ||
        lowerMsg.includes("availability");
      return NextResponse.json(
        {
          error: firstMessage,
          errorType: isAvailability ? "AVAILABILITY_ERROR" : "UNKNOWN_ERROR",
          ...(typedCode ? { code: typedCode } : {}),
          ...(firstIssue?.path.length
            ? { field: firstIssue.path.join(".") }
            : {}),
          timestamp: new Date().toISOString(),
        },
        { status: 400 },
      );
    }

    // #676 CN-1 — the event-checkout lock fails CLOSED on a Redis outage with a
    // typed 503; classifyError is message-only and would mislabel it 500. Honor
    // the structured status so the client sees a retryable 503, not a 500.
    if (error instanceof EventCheckoutLockUnavailableError) {
      return NextResponse.json(
        {
          error:
            "The booking system is briefly busy and your card was not charged. Please try again in a moment.",
          errorType: error.code,
          timestamp: new Date().toISOString(),
        },
        { status: error.httpStatus },
      );
    }

    // B4 — SOLD OUT answered by the optimistic pre-check before the mutex.
    // Terminal until someone cancels: no retryAfter, plain copy.
    if (error instanceof EventFullError) {
      countCheckoutConflict(error.code);
      return NextResponse.json(
        {
          error: error.message,
          errorType: error.code,
          timestamp: new Date().toISOString(),
        },
        { status: error.httpStatus },
      );
    }

    // B4/B8c — typed lock contention: another buyer holds the event mutex, or
    // this same account is mid-checkout on another device. Structured 409 +
    // retryAfter so the client can auto-retry once instead of dead-ending.
    if (
      error instanceof EventCheckoutBusyError ||
      error instanceof LearnerBookingBusyError
    ) {
      countCheckoutConflict(error.code);
      return NextResponse.json(
        {
          error: error.message,
          errorType: error.code,
          retryAfter: error.retryAfterSeconds,
          yourCardWasNotCharged: true,
          timestamp: new Date().toISOString(),
        },
        { status: error.httpStatus },
      );
    }

    // The slot/learner booking locks fail closed the same way;
    // without this branch classifyError mislabelled the outage as a 500.
    if (error instanceof BookingLockUnavailableError) {
      return NextResponse.json(
        {
          error:
            "The booking system is briefly busy and your card was not charged. Please try again in a moment.",
          errorType: error.code,
          timestamp: new Date().toISOString(),
        },
        { status: error.httpStatus },
      );
    }

    // #837 — a frozen wallet (ledger drift caught by reconcile) is a specific,
    // retryable 409, not a generic 500. classifyError is message-only and would
    // mislabel it; honor the structured httpStatus like the lock error above.
    if (error instanceof WalletFrozenError) {
      return NextResponse.json(
        {
          error:
            "This organization's wallet is temporarily on hold pending a balance review. Your card was not charged. Please try again shortly or contact support.",
          errorType: "WALLET_FROZEN",
          timestamp: new Date().toISOString(),
        },
        { status: error.httpStatus },
      );
    }

    // #1477 — an overdrawn wallet reaches here with its own code, so the
    // classifier below would already answer 402. It gets its own branch anyway
    // for the two things that fall-through cannot do: replace a message naming
    // the billing account and the paise figure with copy the buyer can act on,
    // and skip the unconditional `captureException` under it, which would file
    // a routine refusal as an exception.
    if (error instanceof WalletInsufficientFundsError) {
      // #1477 — a modelled refusal, reported like the other business-coded
      // outcomes below so the route's observability stays uniform.
      reportSentryError(error, { subsystem: "checkout", expected: true });
      return NextResponse.json(
        {
          error:
            "This organization's wallet does not have enough balance for this booking. Your card was not charged — ask your billing admin to top it up.",
          errorType: ErrorTypes.WALLET_INSUFFICIENT_FUNDS,
          yourCardWasNotCharged: true,
          timestamp: new Date().toISOString(),
        },
        { status: error.httpStatus },
      );
    }

    // #1407 — invoice funding asserts a verified org domain
    // (lib/payments/checkout/org-funding.ts) and the guard's typed 403 fell
    // through to classifyError, which is message-only and answered 500
    // UNKNOWN_ERROR. Honour the structured status like WalletFrozenError above,
    // so the page can say what the admin has to do.
    if (error instanceof DomainVerificationRequiredError) {
      return NextResponse.json(
        {
          error:
            "Invoice funding requires a verified domain on this organization. Your card was not charged — ask your billing admin to verify the domain, or pay by card instead.",
          errorType: "DOMAIN_VERIFICATION_REQUIRED",
          timestamp: new Date().toISOString(),
        },
        { status: error.httpStatus },
      );
    }

    // An exhausted serialization retry (40001 at a statement or at COMMIT, or
    // 40P01) never committed: nothing was charged and a retry sees the sibling's state.
    if (isWriteConflict(error) || isDeadlock(error)) {
      countCheckoutConflict("SERIALIZATION_CONFLICT");
      reportSentryError(error, {
        subsystem: "checkout",
        op: "serializable-exhausted",
        expected: true,
        level: "warning",
      });
      return notChargedRetryAnswer(ErrorTypes.SERIALIZATION_CONFLICT, 409, 2);
    }

    // Only a timeout after the replay lookup and before the booking commits arrives bare:
    // the lookup's and the booking transaction's (whose COMMIT may have landed) are wrapped.
    // A checkout out of time holds nothing: no commit landed, and a minted order has no PENDING row.
    if (
      isTransactionExpired(error) ||
      isTransactionStartTimeout(error) ||
      isQueryReadTimeout(error) ||
      error instanceof CheckoutDeadlineError
    ) {
      reportSentryError(error, {
        subsystem: "checkout",
        op: "database-timeout",
        expected: true,
        level: "warning",
      });
      return notChargedRetryAnswer(ErrorTypes.DATABASE_BUSY, 503, 5);
    }

    // A taken 1:1 time is an answer the client acts on (refetch the grid), never a fault.
    if (isSlotTaken(error)) {
      countCheckoutConflict(ErrorTypes.SLOT_TAKEN);
      return NextResponse.json(
        {
          error:
            "Someone else booked this time moments ago. Your card was not charged.",
          errorType: ErrorTypes.AVAILABILITY,
          code: ErrorTypes.SLOT_TAKEN,
          yourCardWasNotCharged: true,
          timestamp: new Date().toISOString(),
        },
        { status: 409 },
      );
    }

    // #1477 — an error carrying a registered business code is an ANSWER, not a
    // fault: the classifier below already resolves it to its own status and
    // toast. Capturing it here as an exception is what kept every coded refusal
    // without an explicit branch above — the #1458 programme-cap codes, the
    // #1467 entitlement codes — paging as a checkout incident. Report it the
    // way the modelled refusals inside handleCheckout are reported instead.
    let errorId: string | undefined;
    if (isBusinessRefusal(error)) {
      reportSentryError(error, { subsystem: "checkout", expected: true });
    } else {
      errorId =
        reportSentryError(error, { subsystem: "checkout" }) || undefined;
    }
    if (
      error instanceof NoFreeTimeError &&
      error.reach === "AT_ALL" &&
      replayUserId
    ) {
      await tellExpertNoFreeTime(error.mentorshipPlanId, { id: replayUserId });
    }
    const classified = classifyError(error, "Checkout failed");
    logClassifiedError("Checkout", classified, error);
    if (classified.errorType === ErrorTypes.LOCK_CONTENTION) {
      countCheckoutConflict(classified.errorType);
    }

    // A coded refusal that names a retry window (CREDIT_SHORTFALL after a
    // concurrent spend, #1582 B-P1-01) lets the client auto-retry once.
    const retryAfter = (error as { retryAfter?: unknown } | null)?.retryAfter;
    return NextResponse.json(
      {
        error: classified.isBusinessError
          ? classified.errorMessage
          : withErrorReference(classified.errorMessage, errorId),
        errorType: classified.errorType,
        // #1834 — additive: the booking rule's own code (e.g. ENROLMENT_CLOSED), as bookingRuleResponse sends it.
        ...(error instanceof BookingRuleError ? { code: error.code } : {}),
        // The count the buyer must accept, as this checkout judged it.
        ...(error instanceof RoomUnconfirmedError ? error.room : {}),
        // The start the plan gets instead of the one asked for.
        ...(error instanceof PlanStartMovedError
          ? {
              nextStartsAt: error.nextStartsAt,
              zone: error.zone,
              afterRenewedPlan: error.afterRenewedPlan,
            }
          : {}),
        ...(error instanceof DiscountExhaustedError
          ? {
              code: error.code,
              currentUses: error.currentUses,
              maxUses: error.maxUses,
            }
          : {}),
        ...(error instanceof DiscountPriceChangedError
          ? {
              code: error.code,
              newTotalPaise: error.newTotalPaise,
              previousTotalPaise: error.previousTotalPaise,
              currency: error.currency,
              discountRemoved: error.discountRemoved,
              totalUnchanged: error.totalUnchanged,
            }
          : {}),
        ...(typeof retryAfter === "number" ? { retryAfter } : {}),
        ...(errorId ? { errorId } : {}),
        timestamp: new Date().toISOString(),
      },
      { status: classified.httpStatus },
    );
  }
}
