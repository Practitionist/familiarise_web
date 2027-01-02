"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { formatCurrencyAmount } from "@/utils/formatting";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { CompanyLogo } from "@/components/ui/company-logo";
import { GroupSessionDisclosure } from "@/components/booking/GroupSessionDisclosure";
import {
  purchaseFundingOf,
  type PurchaseFunding,
} from "@/components/booking/CancellationPolicyNote";
import { CheckoutPlanSkeleton } from "@/app/checkout/CheckoutSkeletons";
import { OrgPayerSelector } from "@/app/checkout/components/OrgPayerSelector";
import RazorpayCheckout from "@/app/checkout/components/RazorpayCheckout";
import {
  ReferralCreditsBlock,
  useReferralCreditsBalance,
} from "@/app/checkout/components/referral-credits";
import {
  BillingStateSelect,
  useBillingState,
} from "@/app/checkout/components/BillingStateSelect";
import { CheckoutProblemNotice } from "@/app/checkout/components/CheckoutProblemNotice";
import {
  CheckoutNotice,
  CheckoutSection,
  CheckoutSplit,
  CheckoutStop,
  PayBar,
  PayCard,
  PaymentMethodLine,
  PriceRow,
  type BackLink,
} from "@/app/checkout/components/CheckoutSplit";
import { useCheckoutProblem } from "@/app/checkout/components/use-checkout-problem";
import { useSession } from "@/lib/auth-client";
import { useMaintenanceGuard } from "@/hooks/useMaintenanceGuard";
import { useToast } from "@/hooks/use-toast";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import {
  checkoutResponseSchema,
  createCheckoutData,
  discountPriceChangedSchema,
  type CheckoutInput,
  type DiscountPriceChanged,
  type SupportedCheckoutGateway,
} from "@/schemas/checkout";

import {
  formatPercentage,
  calculatePricing,
  type PricingBreakdown,
} from "../math";
import { PLAN_UNAVAILABLE_MESSAGE } from "../adapters/shared";
import { useHandleApiError } from "../use-handle-api-error";
import { useCheckoutTaxContext } from "../useCheckoutTaxContext";
import {
  REFERRAL_PRICING_QUERY,
  usePriceTerms,
  useReferralPricing,
} from "../useReferralPricing";
import { useOwnOpenOrderCredits } from "../useOwnOpenOrderCredits";
import {
  busyRetryToast,
  createHandleCheckoutSuccess,
  createRazorpayCheckoutHandlers,
  fetchCheckoutWithBusyRetry,
  handleUnifiedCheckout,
  reportPaymentsError,
  useCheckoutAttemptKey,
  type CheckoutApiError,
  type CheckoutPaymentError,
} from "../utils";
import { CheckoutTotals } from "./CheckoutTotals";
import { PlanIncludes } from "./PlanIncludes";
import {
  DiscountCodeField,
  isDiscountRefusal,
  useDiscountCode,
} from "./DiscountCodeField";

/** Every checkout figure is the INR amount charged, to the paisa. */
const formatInr = (paise: number) => formatCurrencyAmount(paise, "INR");

export type CheckoutSearchParams = Record<
  string,
  string | string[] | undefined
>;

/** The plan-specific half of a checkout body; the shell adds who pays and how. */
export type CheckoutPlanFields = Omit<
  Parameters<typeof createCheckoutData>[0],
  | "paymentGateway"
  | "discountCode"
  | "useReferralCredits"
  | "organizationId"
  | "consumerStateCode"
  | "shownTotalPaise"
  | "acceptedUnplacedSessions"
>;

export interface CheckoutHeaderUser {
  name?: string | null;
  image?: string | null;
  workExperiences?: Array<{
    company: string;
    companyDomain: string | null;
    isCurrent: boolean;
  }>;
}

export interface FooterContext {
  pricing: PricingBreakdown;
  taxContext: ReturnType<typeof useCheckoutTaxContext>;
  formatPrice: (paise: number) => string;
  purchaseFunding: PurchaseFunding;
  selectedOrganizationId: string | null;
}

/** How the dev-only Mock Pay button completes an order for one plan type. */
export type MockFlow =
  | { kind: "unified"; type: "WEBINAR" | "CLASS" }
  | {
      kind: "direct";
      successTitle: string;
      confirmation: (data: {
        isZeroAmountPayment?: boolean;
        isMockPayment?: boolean;
      }) => string;
    };

export interface CheckoutErrorRecovery {
  title: string;
  label: string;
  href: string;
}

/**
 * Everything that differs between the four plan checkouts. Each plan type
 * supplies one adapter hook; the shell owns discount, credits, payer, billing
 * state, the totals and the payment controls.
 */
export interface CheckoutPlanAdapter {
  appointmentType: "WEBINAR" | "CLASS" | "CONSULTATION" | "MENTORSHIP";
  isLoading: boolean;
  /** A load or staleness error shown in place of the page. */
  error: string | null;
  /** Replaces the error view's "Go back" with one action, e.g. back to the plan's grid. */
  errorRecovery?: CheckoutErrorRecovery | null;
  /** Set when the loaded plan is incomplete; shown in place of the page. */
  missingMessage: string | null;
  expertProfileId: string | undefined;
  header: {
    user: CheckoutHeaderUser | undefined;
    headline: string;
    typeLabel: string;
    title: string;
  };
  /** The way out of the page; experts when the plan names nowhere better. */
  back?: BackLink;
  detailsTitle: string;
  detailsBanner?: ReactNode;
  detailRows: ReactNode;
  /** Group sessions disclose that other attendees share the room. */
  groupDisclosure: boolean;
  basePricePaise: number;
  pricingTitle: string;
  feeLabel: string;
  /** Only what the plan states; an empty list hides the row. */
  includes: string[];
  renderFooter: (ctx: FooterContext) => ReactNode;
  /** Null hides the Razorpay button (nothing to buy yet). */
  checkoutPlanFields: CheckoutPlanFields | null;
  /**
   * Sessions the buyer accepted may get no time. Apart from the item's fields, so
   * the tick re-reads neither the buyer's open order nor their code.
   */
  acceptedUnplacedSessions?: number;
  /** What the buyer must accept, directly above the pay button. */
  renderAbovePay?: (ctx: FooterContext) => ReactNode;
  soldOut: boolean;
  /** How long a gateway payment's time or seat is held, where it is held. */
  holdNote?: string;
  /** The disabled pay button's label when `soldOut`; event seats read "Sold out". */
  soldOutLabel?: string;
  /** Runs after billing-state validation; false stops the payment. */
  beforePay?: () => Promise<boolean> | boolean;
  /** A refusal this plan type reacts to; true when it also told the buyer, so the shell shows nothing more. */
  onCheckoutRefusal?: (errorData: CheckoutApiError) => boolean;
  /** Gateway-reported failures go through the refusal handler, not the card-decline wording. */
  paymentErrorsAsRefusals?: boolean;
  mockFlow: MockFlow;
  /** Throws a user-facing Error when the mock order cannot be built. */
  preflight?: () => void;
  describeMockError?: (error: Error) => { title: string; description: string };
}

const EXPLORE_BACK: BackLink = {
  href: "/explore/experts",
  label: "Explore experts",
};

/** The notice up to the new total; it names the old one when the server sent it. */
function priceChangeLead(changed: DiscountPriceChanged): string {
  if (changed.totalUnchanged) {
    return "Your discount changed. Your total is still";
  }
  return changed.previousTotalPaise === undefined
    ? "The price changed. New total"
    : `The price changed from ${formatCurrencyAmount(changed.previousTotalPaise, changed.currency)} to`;
}

export function LoadError({
  message,
  recovery,
}: Readonly<{ message: string; recovery: CheckoutErrorRecovery | null }>) {
  const unavailable = !recovery && message === PLAN_UNAVAILABLE_MESSAGE;
  let title = "Unable to load checkout";
  if (recovery) title = recovery.title;
  else if (unavailable) title = "This plan isn't available";
  return (
    <CheckoutStop
      back={EXPLORE_BACK}
      title={title}
      message={message}
      actions={
        recovery ? (
          <Button asChild className="min-h-11">
            <Link href={recovery.href}>{recovery.label}</Link>
          </Button>
        ) : (
          <>
            {unavailable && (
              <Button asChild className="min-h-11">
                <Link href="/explore/experts">Browse experts</Link>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => window.history.back()}
            >
              Go back
            </Button>
          </>
        )
      }
    />
  );
}

function CheckoutHeader({
  header,
}: Readonly<{ header: CheckoutPlanAdapter["header"] }>) {
  const { user } = header;
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 items-center gap-4">
        <Avatar className="h-12 w-12 shrink-0 border">
          <AvatarImage
            src={user?.image || "/placeholder-user.jpg"}
            alt={user?.name || "Expert"}
          />
          <AvatarFallback>
            {user?.name ? user.name.charAt(0) : "C"}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 break-words">
          <div className="font-semibold">{user?.name || "Expert Name"}</div>
          <div className="text-sm text-muted-foreground">{header.headline}</div>
          {user?.workExperiences && user.workExperiences.length > 0 && (
            <div className="mt-1 flex items-center gap-1.5">
              {user.workExperiences.slice(0, 3).map((exp, i) => (
                <CompanyLogo
                  key={`checkout-company-${i}`}
                  companyName={exp.company}
                  companyDomain={exp.companyDomain ?? undefined}
                  size={20}
                  className="border-border"
                />
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="max-w-[45%] shrink-0 break-words text-right">
        <div className="font-semibold">{header.typeLabel}</div>
        <h1 className="text-sm text-muted-foreground">{header.title}</h1>
      </div>
    </div>
  );
}

/**
 * The checkout every plan type shares: payer, billing state, discount code,
 * referral credits, the price breakdown and the payment controls.
 */
export function PlanCheckoutShell({
  useAdapter,
  planId,
  searchParams,
}: Readonly<{
  useAdapter: (
    planId: string,
    searchParams: CheckoutSearchParams,
  ) => CheckoutPlanAdapter;
  planId: string;
  searchParams: CheckoutSearchParams;
}>) {
  const router = useRouter();
  const checkoutTaxContext = useCheckoutTaxContext();
  const {
    availableCredits: baseAvailableCredits,
    isLoadingCredits: isLoadingBaseCredits,
    creditsLoadFailed: baseCreditsLoadFailed,
  } = useReferralCreditsBalance(
    checkoutTaxContext.referralCreditsLoaded,
    checkoutTaxContext.referralCreditsPaise,
  );
  const adapter = useAdapter(planId, searchParams);
  const queryClient = useQueryClient();
  const referralPricing = useReferralPricing(adapter.expertProfileId);
  const priceTerms = usePriceTerms(checkoutTaxContext, referralPricing);

  const [isCheckoutProcessing, setIsCheckoutProcessing] = useState(false);
  const attemptKey = useCheckoutAttemptKey();
  const isProcessingRef = useRef(false);
  const [processingGateway, setProcessingGateway] = useState<string | null>(
    null,
  );
  const [selectedOrganizationId, setSelectedOrganizationId] = useState<
    string | null
  >(null);
  // The item this page buys, so its own open order's credit and code count as the buyer's.
  const openOrderItem = useMemo(
    () =>
      adapter.checkoutPlanFields
        ? createCheckoutData({
            ...adapter.checkoutPlanFields,
            paymentGateway: "RAZORPAY",
            organizationId: selectedOrganizationId ?? undefined,
          })
        : null,
    [adapter.checkoutPlanFields, selectedOrganizationId],
  );
  const held = useOwnOpenOrderCredits(openOrderItem);
  const availableCredits = baseAvailableCredits + held.heldCredits;
  const isLoadingCredits = isLoadingBaseCredits || held.isLoading;
  const creditsLoadFailed = baseCreditsLoadFailed || held.loadFailed;
  const discount = useDiscountCode({
    amountPaise: adapter.basePricePaise,
    expertProfileId: adapter.expertProfileId,
    checkout: openOrderItem,
  });
  const appliedDiscount = discount.applied;
  const [useReferralCredits, setUseReferralCredits] = useState(false);
  const billingState = useBillingState(
    checkoutTaxContext,
    selectedOrganizationId,
  );
  const { validate: validateBillingState } = billingState;
  // An organisation named only for its reports pays nothing: the buyer's own offers and credit stay.
  const orgFunded = !billingState.selectProps.required;
  const spendsCredits = useReferralCredits && !orgFunded;

  const { toast } = useToast();
  const {
    problem,
    setProblem,
    report,
    clear: clearProblem,
  } = useCheckoutProblem();
  const { data: session } = useSession();
  const {
    isBlocked: isMaintenanceBlocked,
    blockReason: maintenanceBlockReason,
  } = useMaintenanceGuard();

  const baseHandleApiError = useHandleApiError(report);
  const {
    refuse: refuseDiscount,
    remove: removeDiscount,
    requote: requoteDiscount,
  } = discount;
  // The order's new total when its discount code stopped giving the quoted one, kept with the
  // choices it was quoted for. Nothing is charged until the buyer confirms it.
  const [requoted, setRequoted] = useState<
    (DiscountPriceChanged & { quotedFor: string }) | null
  >(null);
  // Set when a refusal kept the code: a plan price that then reloads re-reads the code against it.
  const requoteOnNewPrice = useRef(false);
  const pricedAtPaise = useRef(adapter.basePricePaise);
  useEffect(() => {
    if (pricedAtPaise.current === adapter.basePricePaise) return;
    pricedAtPaise.current = adapter.basePricePaise;
    if (!requoteOnNewPrice.current) return;
    requoteOnNewPrice.current = false;
    void requoteDiscount();
  }, [adapter.basePricePaise, requoteDiscount]);
  /** Shows a price-changed refusal in place; false when `body` is not one. */
  const showPriceChange = useCallback(
    (body: unknown): boolean => {
      const changed = discountPriceChangedSchema.safeParse(body);
      if (!changed.success) return false;
      const keptCode = changed.data.discountRemoved
        ? null
        : (appliedDiscount?.code ?? null);
      setRequoted({
        ...changed.data,
        quotedFor: JSON.stringify([
          keptCode,
          spendsCredits,
          selectedOrganizationId,
        ]),
      });
      // A dead code leaves the order; the plan is read again, and a kept code with it.
      if (changed.data.discountRemoved) removeDiscount();
      else if (appliedDiscount) {
        requoteOnNewPrice.current = true;
        void requoteDiscount();
      }
      void queryClient.invalidateQueries({
        queryKey: ["checkout-plan", planId],
      });
      void queryClient.invalidateQueries({
        queryKey: [REFERRAL_PRICING_QUERY],
      });
      return true;
    },
    [
      appliedDiscount,
      planId,
      queryClient,
      removeDiscount,
      requoteDiscount,
      selectedOrganizationId,
      spendsCredits,
    ],
  );
  // A refused discount code is a field problem, shown in the field; everything
  // else is a toast.
  const handleApiError = useCallback(
    (errorData: CheckoutApiError) => {
      if (showPriceChange(errorData)) return;
      if (isDiscountRefusal(errorData)) {
        refuseDiscount(
          errorData.error ??
            "That discount code can't be used on this booking.",
          appliedDiscount?.code,
        );
        return;
      }
      if (adapter.onCheckoutRefusal?.(errorData)) return;
      baseHandleApiError(errorData);
    },
    [
      adapter,
      appliedDiscount?.code,
      baseHandleApiError,
      refuseDiscount,
      showPriceChange,
    ],
  );

  // A booked order is announced; why one was not is kept beside the button.
  const razorpayHandlers = useMemo(
    () => ({
      onPaymentSuccess: createRazorpayCheckoutHandlers(toast).onPaymentSuccess,
      onPaymentError: createRazorpayCheckoutHandlers(report).onPaymentError,
    }),
    [toast, report],
  );
  const { paymentErrorsAsRefusals, onCheckoutRefusal } = adapter;
  const onPaymentError = useCallback(
    (error: CheckoutPaymentError) => {
      if (error.fromGateway) {
        razorpayHandlers.onPaymentError(error);
        return;
      }
      if (showPriceChange(error.body)) return;
      if (isDiscountRefusal({ code: error.code })) {
        refuseDiscount(
          error.description ??
            error.message ??
            "That discount code can't be used on this booking.",
          appliedDiscount?.code,
        );
        return;
      }
      if (paymentErrorsAsRefusals) {
        // The same string arrives as `code` on the body and titles a typed refusal.
        handleApiError({
          outcome: error.outcome,
          error: error.description ?? error.message ?? error.reason,
          errorType: error.errorType ?? error.code,
          code: error.code,
        });
        return;
      }
      // The pay button's refusal reaches the plan type that reacts to it.
      if (
        onCheckoutRefusal?.({
          error: error.description ?? error.message,
          errorType: error.errorType,
          code: error.code,
          body: error.body,
        })
      ) {
        return;
      }
      razorpayHandlers.onPaymentError(error);
    },
    [
      appliedDiscount?.code,
      handleApiError,
      onCheckoutRefusal,
      paymentErrorsAsRefusals,
      razorpayHandlers,
      refuseDiscount,
      showPriceChange,
    ],
  );

  // Calculate pricing before any early return to keep hook order stable.
  const pricing = useMemo(() => {
    let discountPercent = 0;
    let discountAmount = 0;
    if (appliedDiscount) {
      // The preview's own amount already includes the maxDiscountPaise cap and the
      // profitability floor.
      if (appliedDiscount.discountAmount !== undefined) {
        discountAmount = appliedDiscount.discountAmount;
      } else if (appliedDiscount.discountType === "PERCENTAGE") {
        discountPercent = (appliedDiscount.percentBps ?? 0) / 10_000;
      } else if (appliedDiscount.discountType === "FIXED_AMOUNT") {
        discountAmount = appliedDiscount.amountPaise ?? 0;
      }
    }
    return calculatePricing(adapter.basePricePaise, {
      discountPercent: discountAmount > 0 ? 0 : discountPercent,
      discountAmount,
      creditsApplied: spendsCredits ? availableCredits : 0,
      welcomeDiscount:
        appliedDiscount || orgFunded
          ? null
          : referralPricing.data?.welcomeDiscount,
      creditCapBps: referralPricing.data?.creditCapBps,
      promoFeeBps: referralPricing.data?.promoFeeBps,
      gstRegistered: checkoutTaxContext.gstRegistered,
    });
  }, [
    referralPricing.data,
    orgFunded,
    adapter.basePricePaise,
    appliedDiscount,
    spendsCredits,
    availableCredits,
    checkoutTaxContext.gstRegistered,
  ]);

  // The server's price when it answered a free-looking order with a payment.
  const [priceChange, setPriceChange] = useState<{
    amount: number;
    currency: string;
  } | null>(null);
  // Nothing to pay and no credit spent, and no refusal asking for more: one confirm button.
  const isFree =
    pricing.total === 0 &&
    pricing.creditsApplied === 0 &&
    priceChange === null &&
    !(requoted && requoted.newTotalPaise > 0);
  // A free order is the buyer's own: a payer picked before the price fell to zero is cleared.
  if (isFree && selectedOrganizationId) setSelectedOrganizationId(null);

  const buildCheckoutData = useCallback(
    (gateway: SupportedCheckoutGateway): CheckoutInput | null => {
      if (!adapter.checkoutPlanFields) return null;
      return createCheckoutData({
        ...adapter.checkoutPlanFields,
        acceptedUnplacedSessions: adapter.acceptedUnplacedSessions,
        paymentGateway: gateway,
        discountCode: appliedDiscount?.code,
        useReferralCredits: !isFree && spendsCredits,
        organizationId: isFree
          ? undefined
          : (selectedOrganizationId ?? undefined),
        ...(isFree ? {} : billingState.bodyField),
        // The page's figure can carry fractional paise; the buyer saw it rounded to whole paise.
        shownTotalPaise: Math.round(pricing.total),
      });
    },
    [
      adapter.checkoutPlanFields,
      adapter.acceptedUnplacedSessions,
      appliedDiscount?.code,
      isFree,
      selectedOrganizationId,
      spendsCredits,
      billingState.bodyField,
      pricing.total,
    ],
  );

  const handleMockCheckout = useCallback(
    async (gateway: SupportedCheckoutGateway) => {
      clearProblem();
      if (isMaintenanceBlocked) {
        report({
          title: "Checkout unavailable",
          description:
            maintenanceBlockReason ?? "Service temporarily unavailable",
          variant: "destructive",
        });
        return;
      }
      if (!validateBillingState()) return;
      // The ref is the synchronous double-click guard; React state is async.
      if (isProcessingRef.current || isCheckoutProcessing) return;
      isProcessingRef.current = true;

      try {
        setIsCheckoutProcessing(true);
        setProcessingGateway(`${gateway}-mock`);
        adapter.preflight?.();
        const checkoutData = buildCheckoutData(gateway);
        if (!checkoutData) throw new Error("Nothing to check out yet");

        const flow = adapter.mockFlow;
        if (flow.kind === "unified") {
          await handleUnifiedCheckout(
            checkoutData,
            gateway,
            handleApiError,
            createHandleCheckoutSuccess(toast, flow.type),
            true,
            attemptKey(checkoutData),
          );
          return;
        }

        // Structured BUSY 409s auto-retry; the idempotency key keeps that dedupe-safe.
        const response = await fetchCheckoutWithBusyRetry(
          () =>
            fetchWithIdentity("/api/checkout", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...checkoutData,
                isMockPayment: true,
                clientIdempotencyKey: attemptKey(checkoutData),
              }),
            }),
          (waitSeconds, errorType) =>
            toast(busyRetryToast(waitSeconds, errorType)),
        );
        if (!response.ok) {
          handleApiError(await response.json());
          return;
        }
        const data = await response.json();
        if (!checkoutResponseSchema.safeParse(data).success) {
          throw new Error("Invalid response format from server");
        }
        if (!data.success) {
          handleApiError({ error: data.error, errorType: data.errorType });
          return;
        }
        if (
          data.skipPayment ||
          data.isMockPayment ||
          data.isZeroAmountPayment
        ) {
          toast({
            title: flow.successTitle,
            description: flow.confirmation(data),
            variant: "default",
          });
          setTimeout(() => router.push("/dashboard"), 2000);
        }
      } catch (error) {
        reportPaymentsError(error);
        console.error("Checkout error:", error);
        const copy =
          error instanceof Error
            ? (adapter.describeMockError?.(error) ?? {
                title: "Checkout Failed",
                description: error.message,
              })
            : { title: "Checkout Failed", description: "Please try again" };
        report({ ...copy, variant: "destructive" });
      } finally {
        isProcessingRef.current = false;
        setIsCheckoutProcessing(false);
        setProcessingGateway(null);
      }
    },
    [
      adapter,
      attemptKey,
      buildCheckoutData,
      handleApiError,
      isCheckoutProcessing,
      isMaintenanceBlocked,
      maintenanceBlockReason,
      report,
      clearProblem,
      router,
      toast,
      validateBillingState,
    ],
  );

  // Always declared, even when it will not render, so hook order is stable.
  const razorpayData = useMemo(
    () => buildCheckoutData("RAZORPAY"),
    [buildCheckoutData],
  );
  // The confirm sends the total the buyer agreed to, while the page's own pricing may still be re-read.
  const confirmData = useMemo(
    () =>
      razorpayData && requoted
        ? { ...razorpayData, shownTotalPaise: requoted.newTotalPaise }
        : razorpayData,
    [razorpayData, requoted],
  );
  const { beforePay } = adapter;
  const onBeforeCheckout = useCallback(async () => {
    clearProblem();
    if (!isFree && !validateBillingState()) return false;
    return beforePay ? await beforePay() : true;
  }, [isFree, validateBillingState, beforePay, clearProblem]);

  if (adapter.isLoading) return <CheckoutPlanSkeleton />;
  if (adapter.error) {
    return (
      <LoadError
        message={adapter.error}
        recovery={adapter.errorRecovery ?? null}
      />
    );
  }
  if (adapter.missingMessage) {
    return (
      <CheckoutStop
        back={EXPLORE_BACK}
        title="Unable to load checkout"
        message={adapter.missingMessage}
        actions={
          <Button asChild className="min-h-11">
            <Link href="/explore/experts">Browse experts</Link>
          </Button>
        }
      />
    );
  }

  // The notice stands only for the choices it was quoted for; another code, credits or
  // payer is a new quote.
  const awaitingConfirm =
    requoted?.quotedFor ===
    JSON.stringify([
      appliedDiscount?.code ?? null,
      spendsCredits,
      selectedOrganizationId,
    ])
      ? requoted
      : null;

  const footerCtx: FooterContext = {
    pricing,
    taxContext: priceTerms,
    formatPrice: formatInr,
    purchaseFunding: purchaseFundingOf({
      organizationId: orgFunded ? selectedOrganizationId : null,
      toPayPaise: awaitingConfirm?.newTotalPaise ?? pricing.total,
      creditsAppliedPaise: pricing.creditsApplied,
    }),
    selectedOrganizationId,
  };

  // The total is the server's to name: its GST regime and the buyer's offers. A free order needs neither.
  const totalStatus = priceTerms.taxContextStatus;
  const totalKnown = isFree || totalStatus === "loaded";
  const orgName = session?.user?.organizationMemberships?.find(
    (m) => m.organizationId === selectedOrganizationId,
  )?.organizationName;
  const nothingDue = pricing.total === 0;
  // What the press does: an organisation-funded booking and a fully covered one
  // confirm without a payment window.
  let payLabel = "Pay";
  if (totalKnown) {
    if (orgFunded) payLabel = `Book with ${orgName ?? "your organisation"}`;
    else if (nothingDue) payLabel = "Confirm booking";
    else payLabel = `Pay ${formatInr(pricing.total)}`;
  }
  const gatewayPayment = totalKnown && !orgFunded && !nothingDue;
  const payButtonClass = "h-auto min-h-12 w-full whitespace-normal";

  let payButton: ReactNode = null;
  if (adapter.soldOut) {
    payButton = (
      <Button variant="outline" disabled className={payButtonClass}>
        {adapter.soldOutLabel ?? "Sold out"}
      </Button>
    );
  } else if (razorpayData && isFree) {
    payButton = (
      <RazorpayCheckout
        key="free"
        checkoutData={razorpayData}
        onPaymentSuccess={razorpayHandlers.onPaymentSuccess}
        onPaymentError={onPaymentError}
        onProblem={setProblem}
        onBeforeCheckout={onBeforeCheckout}
        disabled={isMaintenanceBlocked || awaitingConfirm !== null}
        className={payButtonClass}
        label="Confirm booking"
        onPaidWhenFree={(order) => {
          // Nothing opens: the buyer reads the new price and presses again.
          setPriceChange(order);
          void queryClient.invalidateQueries({
            queryKey: ["checkout-plan", planId],
          });
        }}
      />
    );
  } else if (razorpayData) {
    payButton = (
      <RazorpayCheckout
        key="paid"
        checkoutData={razorpayData}
        onPaymentSuccess={razorpayHandlers.onPaymentSuccess}
        onPaymentError={onPaymentError}
        onProblem={setProblem}
        onBeforeCheckout={onBeforeCheckout}
        disabled={
          isMaintenanceBlocked || !totalKnown || awaitingConfirm !== null
        }
        className={payButtonClass}
        label={payLabel}
      />
    );
  }

  const payFooter = (
    <>
      <CheckoutProblemNotice problem={problem} />
      {priceChange && (
        <CheckoutNotice tone="warn" role="status">
          <p>
            The price changed to{" "}
            {formatCurrencyAmount(priceChange.amount, priceChange.currency)}.
          </p>
        </CheckoutNotice>
      )}
      {awaitingConfirm && (
        <CheckoutNotice tone="warn" role="alert">
          <p className="font-medium">
            {priceChangeLead(awaitingConfirm)}{" "}
            {formatCurrencyAmount(
              awaitingConfirm.newTotalPaise,
              awaitingConfirm.currency,
            )}
            .
          </p>
          <p>
            {awaitingConfirm.discountRemoved
              ? "Your discount code can no longer be used, so it was removed. Nothing has been charged."
              : appliedDiscount
                ? "Your discount code now gives a different discount. Nothing has been charged."
                : "The price was updated since this page loaded. Nothing has been charged."}
          </p>
          {confirmData && (
            <RazorpayCheckout
              checkoutData={confirmData}
              onPaymentSuccess={razorpayHandlers.onPaymentSuccess}
              onPaymentError={onPaymentError}
              onProblem={setProblem}
              onBeforeCheckout={onBeforeCheckout}
              disabled={
                isMaintenanceBlocked || adapter.soldOut || discount.isApplying
              }
              className={payButtonClass}
              label={
                awaitingConfirm.newTotalPaise === 0
                  ? "Confirm booking"
                  : "Confirm and pay"
              }
            />
          )}
        </CheckoutNotice>
      )}
      {gatewayPayment && <PaymentMethodLine />}
      {totalStatus === "failed" && !isFree && (
        <div className="flex items-center justify-between gap-2 text-sm lg:hidden">
          <p className="text-red-700">The total didn&apos;t load.</p>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={priceTerms.retryTaxContext}
          >
            Try again
          </Button>
        </div>
      )}
      {adapter.renderAbovePay?.(footerCtx)}
      <PayBar total={totalKnown ? formatInr(pricing.total) : null}>
        {payButton}
        {process.env.NODE_ENV === "development" &&
          !isFree &&
          !adapter.soldOut && (
            <Button
              variant="secondary"
              onClick={() => void handleMockCheckout("RAZORPAY")}
              disabled={
                isCheckoutProcessing ||
                isMaintenanceBlocked ||
                !totalKnown ||
                awaitingConfirm !== null
              }
            >
              {isCheckoutProcessing && processingGateway === "RAZORPAY-mock"
                ? "Processing..."
                : "Mock Pay (Razorpay)"}
            </Button>
          )}
      </PayBar>
    </>
  );

  return (
    <CheckoutSplit
      back={adapter.back ?? EXPLORE_BACK}
      aside={
        <PayCard label={adapter.pricingTitle} footer={payFooter}>
          <h2 className="font-semibold">{adapter.pricingTitle}</h2>
          <div className="grid gap-2">
            <PriceRow label={adapter.feeLabel}>
              {formatInr(adapter.basePricePaise)}
            </PriceRow>
            {pricing.discountAmount > 0 && (
              <PriceRow
                label={`${appliedDiscount ? "Discount" : "Welcome discount"}${
                  pricing.discountPercent > 0
                    ? ` (${formatPercentage(pricing.discountPercent)})`
                    : ""
                }`}
                className="text-emerald-800"
              >
                -{formatInr(pricing.discountAmount)}
              </PriceRow>
            )}
            <CheckoutTotals
              pricing={pricing}
              formatPrice={formatInr}
              taxContext={priceTerms}
            />
          </div>
          {!isFree && adapter.renderFooter(footerCtx)}
          {gatewayPayment && !adapter.soldOut && adapter.holdNote && (
            <p className="text-sm text-muted-foreground">{adapter.holdNote}</p>
          )}
        </PayCard>
      }
    >
      <CheckoutSection>
        <CheckoutHeader header={adapter.header} />
      </CheckoutSection>
      <CheckoutSection
        title={adapter.detailsTitle}
        label={adapter.detailsTitle}
      >
        {adapter.detailsBanner}
        <div className="grid gap-2">
          {adapter.detailRows}
          <PlanIncludes lines={adapter.includes} />
        </div>
        {/* Shown before anyone picks who pays. */}
        {adapter.groupDisclosure && <GroupSessionDisclosure />}
      </CheckoutSection>
      {!isFree && (
        <>
          <CheckoutSection>
            <OrgPayerSelector
              selectedOrganizationId={selectedOrganizationId}
              planType={adapter.appointmentType}
              planId={planId}
              eventId={adapter.checkoutPlanFields?.eventId}
              discountCode={appliedDiscount?.code}
              onSelect={setSelectedOrganizationId}
            />
          </CheckoutSection>
          <CheckoutSection>
            <BillingStateSelect {...billingState.selectProps} />
          </CheckoutSection>
        </>
      )}
      <CheckoutSection>
        {/* The buyer changing the code ends a standing quote, so it cannot return for that code later. */}
        <DiscountCodeField
          discount={discount}
          formatPrice={formatInr}
          listPricePaise={adapter.basePricePaise}
          onBuyerEdit={() => setRequoted(null)}
        />
      </CheckoutSection>
      {!isFree && !orgFunded && (
        <CheckoutSection>
          <ReferralCreditsBlock
            availableCredits={availableCredits}
            isLoadingCredits={isLoadingCredits}
            creditsLoadFailed={creditsLoadFailed}
            useReferralCredits={useReferralCredits}
            onCheckedChange={setUseReferralCredits}
            formatPrice={formatInr}
          />
        </CheckoutSection>
      )}
    </CheckoutSplit>
  );
}
