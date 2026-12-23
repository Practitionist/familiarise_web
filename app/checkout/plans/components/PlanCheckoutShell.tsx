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
import { CreditCard as CreditCardIcon } from "lucide-react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CompanyLogo } from "@/components/ui/company-logo";
import { Separator } from "@/components/ui/separator";
import { GroupSessionDisclosure } from "@/components/booking/GroupSessionDisclosure";
import type { PurchaseFunding } from "@/components/booking/CancellationPolicyNote";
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
import { useReferralPricing } from "../useReferralPricing";
import { useOwnOpenOrderCredits } from "../useOwnOpenOrderCredits";
import {
  busyRetryToast,
  createHandleCheckoutSuccess,
  createRazorpayCheckoutHandlers,
  fetchCheckoutWithBusyRetry,
  handleUnifiedCheckout,
  paymentGateways,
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
  soldOut: boolean;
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

/** One label and value line of the details or pricing card. */
export function CheckoutDetailRow({
  label,
  children,
  className,
}: Readonly<{ label: string; children: ReactNode; className?: string }>) {
  return (
    <div className="flex items-center justify-between">
      <div className="text-muted-foreground">{label}</div>
      <div className={className}>{children}</div>
    </div>
  );
}

const LOAD_ERROR_BUTTON =
  "mt-5 inline-flex min-h-11 items-center rounded-lg bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors";

export function LoadError({
  message,
  recovery,
}: Readonly<{ message: string; recovery: CheckoutErrorRecovery | null }>) {
  const unavailable = !recovery && message === PLAN_UNAVAILABLE_MESSAGE;
  let title = "Unable to load checkout";
  if (recovery) title = recovery.title;
  else if (unavailable) title = "This plan isn't available";
  return (
    <div className="col-span-full flex items-center justify-center min-h-screen bg-muted">
      <div
        className="bg-foreground border border-border text-background p-8 max-w-md w-full mx-4 text-center rounded-xl shadow-xl"
        role="alert"
      >
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-background/10">
          <svg
            className="h-6 w-6 text-background/70"
            fill="none"
            viewBox="0 0 24 24"
            strokeWidth={1.5}
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z"
            />
          </svg>
        </div>
        <p className="font-semibold text-lg mb-2">{title}</p>
        <p className="text-background/70 text-sm">{message}</p>
        {recovery ? (
          <Link href={recovery.href} className={LOAD_ERROR_BUTTON}>
            {recovery.label}
          </Link>
        ) : (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {unavailable && (
              <Link href="/explore/experts" className={LOAD_ERROR_BUTTON}>
                Browse experts
              </Link>
            )}
            <button
              type="button"
              onClick={() => window.history.back()}
              className={LOAD_ERROR_BUTTON}
            >
              Go back
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function CheckoutHeader({
  header,
}: Readonly<{ header: CheckoutPlanAdapter["header"] }>) {
  const { user } = header;
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex items-center gap-4 min-w-0">
        <Avatar className="w-12 h-12 border shrink-0">
          <AvatarImage
            src={user?.image || "/placeholder-user.jpg"}
            alt={user?.name || "Consultant"}
          />
          <AvatarFallback>
            {user?.name ? user.name.charAt(0) : "C"}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <div className="font-semibold truncate">
            {user?.name || "Consultant Name"}
          </div>
          <div className="text-sm text-muted-foreground truncate">
            {header.headline}
          </div>
          {user?.workExperiences && user.workExperiences.length > 0 && (
            <div className="flex items-center gap-1.5 mt-1">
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
      <div className="text-right min-w-0">
        <div className="font-semibold">{header.typeLabel}</div>
        <div className="text-sm text-muted-foreground truncate">
          {header.title}
        </div>
      </div>
    </div>
  );
}

function PaymentGatewayCards({
  adapter,
  razorpay,
  isCheckoutProcessing,
  processingGateway,
  mockPayBlocked,
  onMockPay,
}: Readonly<{
  adapter: CheckoutPlanAdapter;
  razorpay: ReactNode;
  isCheckoutProcessing: boolean;
  processingGateway: string | null;
  mockPayBlocked: boolean;
  onMockPay: (gateway: SupportedCheckoutGateway) => void;
}>) {
  return (
    <div className="grid gap-4">
      <div className="grid gap-2">
        <div className="font-semibold">Payment</div>
        <div className="text-muted-foreground">
          Select your preferred payment method
        </div>
      </div>
      {paymentGateways.map((gateway) => (
        <Card key={gateway.gateway} className="border-border">
          <CardHeader>
            <CardTitle className="text-foreground">{gateway.name}</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-4 min-w-0">
                <CreditCardIcon className="w-8 h-8 text-muted-foreground shrink-0" />
                <div className="min-w-0">
                  <div className="font-semibold text-foreground">
                    Credit/Debit Card
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {gateway.description}
                  </div>
                </div>
              </div>
              {adapter.soldOut ? (
                <Button variant="outline" disabled>
                  {adapter.soldOutLabel ?? "Sold out"}
                </Button>
              ) : gateway.isActive ? (
                <div className="flex gap-2">
                  {gateway.gateway === "RAZORPAY" ? razorpay : null}
                  {process.env.NODE_ENV === "development" && (
                    <Button
                      variant="secondary"
                      onClick={() => onMockPay(gateway.gateway)}
                      disabled={isCheckoutProcessing || mockPayBlocked}
                    >
                      {isCheckoutProcessing &&
                      processingGateway === `${gateway.gateway}-mock` ? (
                        <>
                          <div className="animate-spin rounded-full h-4 w-4 border-t-2 border-b-2 border-current mr-2"></div>
                          Processing...
                        </>
                      ) : (
                        `Mock Pay (${gateway.name})`
                      )}
                    </Button>
                  )}
                </div>
              ) : (
                <Button variant="outline" disabled>
                  Coming Soon
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      ))}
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

  // Derived from the buyer's own funding choices, so the refund-rail promise
  // under the price moves the moment they change how they pay.
  const purchaseFunding: PurchaseFunding = selectedOrganizationId
    ? { kind: "organization", name: null }
    : useReferralCredits
      ? { kind: "credits" }
      : { kind: "gateway" };

  const { toast } = useToast();
  const {
    isBlocked: isMaintenanceBlocked,
    blockReason: maintenanceBlockReason,
  } = useMaintenanceGuard();

  const baseHandleApiError = useHandleApiError(toast);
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
          useReferralCredits,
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
      return true;
    },
    [
      appliedDiscount,
      planId,
      queryClient,
      removeDiscount,
      requoteDiscount,
      selectedOrganizationId,
      useReferralCredits,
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

  const razorpayHandlers = useMemo(
    () => createRazorpayCheckoutHandlers(toast),
    [toast],
  );
  const { paymentErrorsAsRefusals, onCheckoutRefusal } = adapter;
  const onPaymentError = useCallback(
    (error: CheckoutPaymentError) => {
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
      creditsApplied: useReferralCredits ? availableCredits : 0,
      welcomeDiscount:
        appliedDiscount || selectedOrganizationId
          ? null
          : referralPricing?.welcomeDiscount,
      creditCapBps: referralPricing?.creditCapBps,
      promoFeeBps: referralPricing?.promoFeeBps,
      gstRegistered: checkoutTaxContext.gstRegistered,
    });
  }, [
    referralPricing,
    selectedOrganizationId,
    adapter.basePricePaise,
    appliedDiscount,
    useReferralCredits,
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
        paymentGateway: gateway,
        discountCode: appliedDiscount?.code,
        useReferralCredits:
          isFree || selectedOrganizationId ? false : useReferralCredits,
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
      appliedDiscount?.code,
      isFree,
      selectedOrganizationId,
      useReferralCredits,
      billingState.bodyField,
      pricing.total,
    ],
  );

  const handleMockCheckout = useCallback(
    async (gateway: SupportedCheckoutGateway) => {
      if (isMaintenanceBlocked) {
        toast({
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
        toast({ ...copy, variant: "destructive" });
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
    if (!isFree && !validateBillingState()) return false;
    return beforePay ? await beforePay() : true;
  }, [isFree, validateBillingState, beforePay]);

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
      <div className="flex items-center justify-center h-screen">
        <p>{adapter.missingMessage}</p>
      </div>
    );
  }

  // The notice stands only for the choices it was quoted for; another code, credits or
  // payer is a new quote.
  const awaitingConfirm =
    requoted?.quotedFor ===
    JSON.stringify([
      appliedDiscount?.code ?? null,
      useReferralCredits,
      selectedOrganizationId,
    ])
      ? requoted
      : null;

  const footerCtx: FooterContext = {
    pricing,
    taxContext: checkoutTaxContext,
    formatPrice: formatInr,
    purchaseFunding,
    selectedOrganizationId,
  };

  return (
    <>
      <div className="flex min-w-0 flex-col gap-6 border-r border-border bg-gradient-to-br from-muted via-background to-muted p-6 sm:p-8">
        <CheckoutHeader header={adapter.header} />
        <Separator className="bg-border" />
        <div className="grid gap-2">
          <div className="font-semibold">{adapter.detailsTitle}</div>
          {adapter.detailsBanner}
          <div className="grid gap-2">{adapter.detailRows}</div>
        </div>
        {/* Shown before anyone picks who pays. */}
        {adapter.groupDisclosure && <GroupSessionDisclosure />}
        {!isFree && (
          <>
            <Separator className="bg-border" />
            <OrgPayerSelector
              selectedOrganizationId={selectedOrganizationId}
              planType={adapter.appointmentType}
              planId={planId}
              onSelect={(id) => {
                setSelectedOrganizationId(id);
                // An organisation payer forces referral credits off.
                if (id) setUseReferralCredits(false);
              }}
            />
            <Separator className="bg-border" />
            <BillingStateSelect {...billingState.selectProps} />
          </>
        )}
        <Separator className="bg-border" />
        {/* The buyer changing the code ends a standing quote, so it cannot return for that code later. */}
        <DiscountCodeField
          discount={discount}
          formatPrice={formatInr}
          listPricePaise={adapter.basePricePaise}
          onBuyerEdit={() => setRequoted(null)}
        />
        {!isFree && (
          <>
            <Separator className="bg-border" />
            <ReferralCreditsBlock
              availableCredits={availableCredits}
              isLoadingCredits={isLoadingCredits}
              creditsLoadFailed={creditsLoadFailed}
              useReferralCredits={useReferralCredits}
              onCheckedChange={setUseReferralCredits}
              formatPrice={formatInr}
            />
          </>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-8 p-6 sm:p-8 bg-card">
        <Card
          role="region"
          aria-label={adapter.pricingTitle}
          className="border-border shadow-sm"
        >
          <CardHeader>
            <CardTitle className="text-foreground">
              {adapter.pricingTitle}
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="grid gap-2">
              <div className="flex items-center justify-between">
                <div>{adapter.feeLabel}</div>
                <div>{formatInr(adapter.basePricePaise)}</div>
              </div>
              <PlanIncludes lines={adapter.includes} />
            </div>
            <Separator className="bg-border" />
            <div className="grid gap-2">
              <div className="flex items-center justify-between">
                <div>Subtotal</div>
                <div>{formatInr(pricing.subtotal)}</div>
              </div>
              {pricing.discountAmount > 0 && (
                <div className="flex items-center justify-between text-green-600">
                  <div>
                    {appliedDiscount ? "Discount" : "Welcome discount"}{" "}
                    {pricing.discountPercent > 0 &&
                      `(${formatPercentage(pricing.discountPercent)})`}
                  </div>
                  <div>-{formatInr(pricing.discountAmount)}</div>
                </div>
              )}
              {priceChange && (
                <p
                  role="status"
                  className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                >
                  The price changed to{" "}
                  {formatCurrencyAmount(
                    priceChange.amount,
                    priceChange.currency,
                  )}
                  .
                </p>
              )}
              {awaitingConfirm && (
                <div
                  role="alert"
                  className="grid gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-900"
                >
                  <p className="font-medium">
                    {awaitingConfirm.totalUnchanged
                      ? "Your discount changed. Your total is still"
                      : "The price changed. New total"}{" "}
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
                    <div className="flex justify-end">
                      <RazorpayCheckout
                        checkoutData={confirmData}
                        onPaymentSuccess={razorpayHandlers.onPaymentSuccess}
                        onPaymentError={onPaymentError}
                        onBeforeCheckout={onBeforeCheckout}
                        disabled={
                          isMaintenanceBlocked ||
                          adapter.soldOut ||
                          discount.isApplying
                        }
                        label={
                          awaitingConfirm.newTotalPaise === 0
                            ? "Confirm booking"
                            : "Confirm and pay"
                        }
                      />
                    </div>
                  )}
                </div>
              )}
              <CheckoutTotals
                pricing={pricing}
                formatPrice={formatInr}
                taxContext={checkoutTaxContext}
              />
              {!isFree && adapter.renderFooter(footerCtx)}
            </div>
          </CardContent>
        </Card>
        {isFree ? (
          <div className="flex justify-end">
            {adapter.soldOut ? (
              <Button variant="outline" disabled>
                {adapter.soldOutLabel ?? "Sold out"}
              </Button>
            ) : razorpayData ? (
              <RazorpayCheckout
                checkoutData={razorpayData}
                onPaymentSuccess={razorpayHandlers.onPaymentSuccess}
                onPaymentError={onPaymentError}
                onBeforeCheckout={onBeforeCheckout}
                disabled={isMaintenanceBlocked || awaitingConfirm !== null}
                label="Confirm booking"
                onPaidWhenFree={(order) => {
                  // Nothing opens: the buyer reads the new price and presses again.
                  setPriceChange(order);
                  void queryClient.invalidateQueries({
                    queryKey: ["checkout-plan", planId],
                  });
                }}
              />
            ) : null}
          </div>
        ) : (
          <PaymentGatewayCards
            adapter={adapter}
            isCheckoutProcessing={isCheckoutProcessing}
            processingGateway={processingGateway}
            mockPayBlocked={isMaintenanceBlocked || awaitingConfirm !== null}
            onMockPay={(gateway) => void handleMockCheckout(gateway)}
            razorpay={
              razorpayData ? (
                <RazorpayCheckout
                  checkoutData={razorpayData}
                  onPaymentSuccess={razorpayHandlers.onPaymentSuccess}
                  onPaymentError={onPaymentError}
                  onBeforeCheckout={onBeforeCheckout}
                  disabled={
                    isMaintenanceBlocked ||
                    adapter.soldOut ||
                    awaitingConfirm !== null
                  }
                />
              ) : null
            }
          />
        )}
      </div>
    </>
  );
}
