"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import * as Sentry from "@sentry/nextjs";
import { z } from "zod";

import { OUTLINE, PRIMARY } from "@/components/explore/details/styles";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { loadScript, reportPaymentsError } from "@/app/checkout/plans/utils";
import { useCheckoutFlags } from "@/app/checkout/components/CheckoutFlags";
import { buildCheckoutOptions } from "@/lib/payments/client/checkout-options";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { apiErrorSchema, errorMessageFromBody } from "@/lib/fetch-helpers";
import { ErrorTypes } from "@/lib/errors/classification/payment-error-classification";
import { getErrorToast } from "@/lib/errors/mapping/payment-error-toast-map";
import { useSession } from "@/lib/auth-client";
import { BuyerFiles } from "@/components/digital-products/reviews/BuyerFilesWithReview";
import type {
  BuyerFile,
  RemovedBuyerFile,
} from "@/lib/digital-products/buyer-files";
import type { ProductSectionHeading } from "@/lib/digital-products/sections";
import { ownProductNotice } from "@/lib/digital-products/constants";
import { formatCurrencyAmount } from "@/utils/formatting";
import { cn } from "@/utils/tailwind";
import type { DigitalProductQuote } from "@/lib/payments/pricing/digital-product-price";
import type { PurchaseDigitalProductBody } from "@/schemas/digital-products";
import {
  EARLIER_PRICE_NOTE,
  PriceWithEarlier,
  useEarlierPriceShown,
} from "@/components/digital-products/StruckPrice";

const hasOnboardingCode = (body: unknown): boolean =>
  z.object({ code: z.literal("ONBOARDING_REQUIRED") }).safeParse(body).success;

export type ProductViewer =
  | { kind: "signed-out" }
  | {
      kind: "owner";
      /** False when buyers cannot buy it now: archived, or its organisation is not selling. */
      onSale?: boolean;
    }
  | {
      kind: "buyer";
      name?: string;
      email?: string;
      /** Set when an earlier purchase of this product was refunded. */
      refundedAt?: string | null;
    }
  | {
      kind: "owned";
      libraryHref: string | null;
      free: boolean;
      /** Paid and not yet played or downloaded. */
      refundable: boolean;
      files: BuyerFile[];
      removed: RemovedBuyerFile[];
      sections: ProductSectionHeading[];
    };

const orderSchema = z.object({
  data: z.object({
    purchaseId: z.string(),
    orderId: z.string(),
    amount: z.number(),
    currency: z.string(),
    customerId: z.string().optional(),
  }),
});
const purchaseStatusSchema = z.object({
  data: z.object({
    status: z.enum(["PENDING", "SUCCEEDED", "FAILED", "REFUNDED"]),
  }),
});
type PurchaseStatus = z.infer<typeof purchaseStatusSchema>["data"]["status"];

const MEMBERS_ONLY =
  "This product is sold only to the organisation's active members.";
const POLL_FIRST_MS = 1_000;
const POLL_MAX_MS = 5_000;
const CONFIRM_BUDGET_MS = 60_000;
/** Re-asks Razorpay this often; verify shares the 10-per-minute money limiter. */
const REVERIFY_MS = 15_000;
const RAZORPAY_SCRIPT = "https://checkout.razorpay.com/v1/checkout.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function readStatus(
  url: string,
  init?: RequestInit,
): Promise<PurchaseStatus | null> {
  const res = await fetch(url, { cache: "no-store", ...init });
  if (!res.ok) return null;
  const parsed = purchaseStatusSchema.safeParse(await res.json());
  return parsed.success ? parsed.data.data.status : null;
}

const settledStatus = (s: PurchaseStatus | null) =>
  s === "SUCCEEDED" || s === "REFUNDED";

/**
 * Ask the server to check Razorpay at once, then poll with backoff for up to a
 * minute, re-checking Razorpay now and then. FAILED is not final here: an
 * earlier declined attempt on the same order marks it FAILED before the
 * successful retry's capture lands.
 */
async function confirmPurchase(purchaseId: string): Promise<PurchaseStatus> {
  const path = `/api/digital-products/purchases/${encodeURIComponent(purchaseId)}`;
  const verify = () => readStatus(`${path}/verify`, { method: "POST" });
  const deadline = Date.now() + CONFIRM_BUDGET_MS;
  let lastVerify = Date.now();
  let status = await verify();
  let delay = POLL_FIRST_MS;
  while (!settledStatus(status) && Date.now() < deadline) {
    await sleep(delay);
    delay = Math.min(delay * 1.5, POLL_MAX_MS);
    if (Date.now() - lastVerify >= REVERIFY_MS) {
      lastVerify = Date.now();
      status = await verify();
    } else {
      status = await readStatus(path);
    }
  }
  return status ?? "PENDING";
}

const HEADING = "font-headline text-2xl font-extrabold leading-tight";
const NOTE = "rounded-xl bg-white p-3 text-[0.9375rem]";

function PriceBreakdown({ quote }: Readonly<{ quote: DigitalProductQuote }>) {
  if (quote.taxPaise === 0) {
    return <p className="text-sm">No GST applies</p>;
  }
  return (
    <p className="text-sm">
      {formatCurrencyAmount(quote.basePaise, "INR")} +{" "}
      {formatCurrencyAmount(quote.taxPaise, "INR")} GST
    </p>
  );
}

/** Buy, claim or download a digital product; the page decides who the viewer is. */
export function ProductPurchasePanel({
  productId,
  slug,
  title,
  quote,
  viewer,
  earlierTotalPaise = null,
  earlierUntil = null,
}: Readonly<{
  productId: string;
  slug: string;
  title: string;
  /** Null for a free product; the server derives it as the purchase route would charge. */
  quote: DigitalProductQuote | null;
  viewer: ProductViewer;
  /** The recorded earlier price as this buyer's total, struck through beside the current one. */
  earlierTotalPaise?: number | null;
  /** When the earlier price stops showing (ISO), so a tab left open drops it. */
  earlierUntil?: string | null;
}>) {
  const router = useRouter();
  const { data: session } = useSession();
  const signedIn = Boolean(session?.user);
  // A cached signed-out render can outlive the sign-in redirect; re-render on the server.
  useEffect(() => {
    if (viewer.kind === "signed-out" && signedIn) router.refresh();
  }, [viewer.kind, signedIn, router]);
  const { toast } = useToast();
  const { emiEnabled } = useCheckoutFlags();
  const [busy, setBusy] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirming, setConfirming] = useState(false);
  /** A purchase checkout reported paid that is not confirmed yet. */
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const isFree = quote === null;
  const earlierShown = useEarlierPriceShown(earlierUntil);
  const earlierText =
    earlierShown && earlierTotalPaise !== null
      ? formatCurrencyAmount(earlierTotalPaise, "INR")
      : null;
  const priceText = quote
    ? formatCurrencyAmount(quote.totalPaise, "INR")
    : "Free";

  const failed = (description: string) =>
    toast({
      title: "That didn't go through",
      description,
      variant: "destructive",
    });
  /** A refused buy or claim: the members-only refusal has its own words. */
  const refused = (body: unknown, fallback: string) => {
    const parsed = apiErrorSchema.safeParse(body);
    if (parsed.success && parsed.data.code === "ORG_MEMBERSHIP_REQUIRED") {
      toast({
        ...getErrorToast(ErrorTypes.ORG_MEMBERSHIP_REQUIRED, MEMBERS_ONLY),
        variant: "destructive",
      });
      return;
    }
    failed(errorMessageFromBody(body, fallback));
  };

  const settle = async (purchaseId: string) => {
    setBusy(true);
    setConfirming(true);
    setUnconfirmed(null);
    const status = await confirmPurchase(purchaseId).catch(
      (): PurchaseStatus => "PENDING",
    );
    setConfirming(false);
    setBusy(false);
    if (status === "PENDING" || status === "FAILED") setUnconfirmed(purchaseId);
    if (status === "SUCCEEDED") {
      toast({ title: "It's yours", description: "Your files are ready." });
      router.refresh();
    } else if (status === "PENDING" || status === "FAILED") {
      // Checkout reported success, so the sweep settles a capture the webhook missed.
      toast({
        title: "Payment received, still confirming",
        description:
          "It will appear in your library within a few minutes. You won't be charged twice.",
      });
      return;
    } else {
      failed(
        "This payment was refunded, so the product is not in your library. The money goes back to your original payment method.",
      );
    }
  };

  const claim = async () => {
    setBusy(true);
    try {
      const res = await fetchWithIdentity(
        `/api/digital-products/${encodeURIComponent(productId)}/claim`,
        { method: "POST" },
      );
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        // `fetchWithIdentity` is already on its way to onboarding.
        if (hasOnboardingCode(body)) return;
        refused(body, "Couldn't add it to your library.");
        router.refresh();
        return;
      }
      toast({ title: "Added to your library" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const buy = async () => {
    setBusy(true);
    let opened = false;
    try {
      const res = await fetchWithIdentity(
        `/api/digital-products/${encodeURIComponent(productId)}/purchase`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            refundWindowAcknowledged: true,
          } satisfies PurchaseDigitalProductBody),
        },
      );
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        // `fetchWithIdentity` is already on its way to onboarding.
        if (hasOnboardingCode(body)) return;
        refused(body, "Couldn't start the payment.");
        router.refresh();
        return;
      }
      const order = orderSchema.parse(body).data;
      const loaded = await loadScript(RAZORPAY_SCRIPT).catch(() => false);
      if (!loaded || !window.Razorpay) {
        failed(
          "The payment window couldn't load. Disable ad blockers and try again.",
        );
        return;
      }
      const rzp = new window.Razorpay(
        buildCheckoutOptions({
          keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
          orderId: order.orderId,
          amount: order.amount,
          currency: order.currency,
          name: "Familiarise",
          description: title,
          customerId: order.customerId,
          hideEmi: !emiEnabled,
          theme: { color: "#2563EB" },
          prefill:
            viewer.kind === "buyer"
              ? { name: viewer.name, email: viewer.email }
              : undefined,
          handler: () => void settle(order.purchaseId),
          onDismiss: () => setBusy(false),
        }),
      );
      let reported = false;
      rzp.on("payment.failed", ({ error }) => {
        // Razorpay's own sentence already says what to try next.
        toast({
          title: "The payment didn't go through",
          description:
            error.description?.trim() ||
            "You can try again or choose another payment method.",
          variant: "destructive",
        });
        // One event per checkout, grouped by the gateway's code.
        if (reported) return;
        reported = true;
        Sentry.captureMessage("digital product payment failed", {
          level: "warning",
          tags: { subsystem: "payments", gatewayCode: error.code },
          fingerprint: [
            "digital-product-payment-failed",
            error.code ?? "unknown",
          ],
          extra: { reason: error.reason },
        });
      });
      rzp.open();
      opened = true;
    } catch (error) {
      reportPaymentsError(error);
      failed("Couldn't start the payment. Please try again.");
    } finally {
      if (!opened) setBusy(false);
    }
  };

  if (viewer.kind === "owned") {
    return (
      <div className="space-y-4">
        <div>
          <h2 className={HEADING}>You own this</h2>
          <p>Downloads never expire.</p>
        </div>
        {viewer.libraryHref && (
          <Link href={viewer.libraryHref} className={cn(PRIMARY, "w-full")}>
            Open library
          </Link>
        )}
        <div className="rounded-2xl bg-white p-3">
          <BuyerFiles
            productId={productId}
            files={{
              files: viewer.files,
              removed: viewer.removed,
              sections: viewer.sections,
              free: viewer.free,
              refundable: viewer.refundable,
            }}
          />
        </div>
      </div>
    );
  }

  if (viewer.kind === "owner" && viewer.onSale === false) {
    return (
      <div>
        <h2 className={HEADING}>No longer on sale</h2>
        <p className="mt-2">
          This product is not on sale, so no one can buy it here. Buyers who
          hold it keep their files.
        </p>
      </div>
    );
  }

  let heading = isFree ? "Free to keep" : "Buy once, keep it";
  if (viewer.kind === "owner") heading = "Your product";

  return (
    <div className="space-y-3">
      <div>
        <h2 className={HEADING}>{heading}</h2>
        <p className="mt-3 whitespace-nowrap font-headline text-[clamp(2.75rem,3.6vw,3.5rem)] font-extrabold leading-none tracking-[-0.045em] [&_s]:text-2xl">
          <PriceWithEarlier current={priceText} earlier={earlierText} />
        </p>
        {quote && <PriceBreakdown quote={quote} />}
        {earlierText !== null && (
          <p className="text-sm">{EARLIER_PRICE_NOTE}</p>
        )}
      </div>
      {viewer.kind === "signed-out" && (
        <Link
          href={`/auth/signin?callbackUrl=${encodeURIComponent(`/explore/products/${slug}`)}`}
          className={cn(PRIMARY, "w-full")}
        >
          {isFree ? "Sign in to get it free" : "Sign in to buy"}
        </Link>
      )}
      {viewer.kind === "owner" && (
        <p className={NOTE}>{ownProductNotice(isFree)}</p>
      )}
      {viewer.kind === "buyer" && viewer.refundedAt && (
        <p role="status" className={NOTE}>
          Your earlier purchase was refunded on{" "}
          {new Date(viewer.refundedAt).toLocaleDateString("en-IN", {
            dateStyle: "medium",
            timeZone: "Asia/Kolkata",
          })}
          , so it is no longer in your library. You can buy it again.
        </p>
      )}
      {viewer.kind === "buyer" && !isFree && (
        <div className="flex min-h-11 items-start gap-3 border-t-[1.5px] border-page-line pt-3">
          <Checkbox
            id="refund-window-ack"
            checked={acknowledged}
            onCheckedChange={(next) => setAcknowledged(next === true)}
            className="mt-0.5 h-5 w-5 bg-white"
          />
          <Label
            htmlFor="refund-window-ack"
            className="cursor-pointer text-[0.9375rem] font-semibold leading-snug"
          >
            I understand the refund window ends when I first play or download a
            file
          </Label>
        </div>
      )}
      {viewer.kind === "buyer" && (
        <button
          type="button"
          className={cn(PRIMARY, "w-full")}
          disabled={busy || (!isFree && !acknowledged)}
          onClick={() => void (isFree ? claim() : buy())}
        >
          {busy && <Loader2 className="h-4 w-4 motion-safe:animate-spin" />}
          {confirming && "Confirming payment…"}
          {!confirming && (isFree ? "Get for free" : `Buy for ${priceText}`)}
        </button>
      )}
      {confirming && (
        <p role="status" className="text-sm">
          Confirming your payment. This can take up to a minute. You won’t be
          charged twice.
        </p>
      )}
      {!confirming && unconfirmed && (
        <button
          type="button"
          className={cn(OUTLINE, "w-full")}
          onClick={() => void settle(unconfirmed)}
        >
          Check again
        </button>
      )}
      <p className="text-sm">
        {isFree
          ? "Free to download once it’s in your library."
          : "One payment, lifetime access. Refundable until you first play or download a file."}
      </p>
      {!isFree && viewer.kind !== "owner" && (
        <p className="text-sm">
          No booking fee. The total is shown before you pay.
        </p>
      )}
    </div>
  );
}
