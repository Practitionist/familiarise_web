"use client";

import { useEffect, useId } from "react";
import { useSession } from "@/lib/auth-client";
import { useQueries, useQuery } from "@tanstack/react-query";
import Image from "next/image";
import Link from "next/link";
import { Building2, CreditCard, AlertTriangle, Ban, Info } from "lucide-react";
import type { CoveredPlanType } from "@prisma/client";
import { dataConsentHref } from "@/lib/dashboard/account-href";
import { payerSentence } from "@/lib/appointments/payment-display";
import { limitPeriodWords } from "@/lib/payments/billing/limit-words";
import {
  CheckoutPreviewResponseSchema,
  type CheckoutPreviewResponse,
} from "@/schemas/organizations";

interface OrgPayerSelectorProps {
  selectedOrganizationId: string | null;
  onSelect: (organizationId: string | null) => void;
  /**
   * #777 §C — when provided, the selector previews whether billing this plan to
   * the selected org will breach its cap and warns BEFORE pay. Optional so
   * existing callers without plan context keep working unchanged.
   */
  planType?: CoveredPlanType;
  planId?: string;
  /** The event being bought, whose sessions left set a class's price. */
  eventId?: string;
  /** The code applied on the page; the quote takes the same discount as checkout. */
  discountCode?: string;
  /** A mentorship's start and the plan it renews, which name the period whose limit it uses. */
  schedulingPeriodStartsAt?: string;
  renewsMentorshipId?: string;
}

/** What the preview prices: the plan and what the page knows of this order. */
type QuotedOrder = Omit<
  OrgPayerSelectorProps,
  "selectedOrganizationId" | "onSelect"
>;

const inr = (paise: number) => `₹${(paise / 100).toLocaleString("en-IN")}`;

/** One preview per organisation and order, shared by the payer rows and the overage warning. */
function checkoutPreviewQuery(organizationId: string, order: QuotedOrder) {
  const {
    planType,
    planId,
    eventId,
    discountCode,
    schedulingPeriodStartsAt,
    renewsMentorshipId,
  } = order;
  return {
    queryKey: [
      "overage-preview",
      organizationId,
      planType,
      planId,
      eventId,
      discountCode,
      schedulingPeriodStartsAt,
      renewsMentorshipId,
    ],
    queryFn: async () => {
      const query = new URLSearchParams({
        planType: planType ?? "",
        planId: planId ?? "",
        ...(eventId ? { eventId } : {}),
        ...(discountCode ? { discountCode } : {}),
        ...(schedulingPeriodStartsAt ? { schedulingPeriodStartsAt } : {}),
        ...(renewsMentorshipId ? { renewsMentorshipId } : {}),
      });
      const res = await fetch(
        `/api/organizations/${organizationId}/checkout/overage-preview?${query}`,
      );
      if (!res.ok) throw new Error("preview failed");
      return CheckoutPreviewResponseSchema.parse(await res.json());
    },
    enabled: Boolean(planType && planId),
    staleTime: 30_000,
    retry: false,
  };
}

/** "4 of 8 sessions fit your organisation's limit now. The rest wait until the limit is renewed or raised." */
function sessionsFitSentence({
  fit,
  total,
  from,
}: NonNullable<CheckoutPreviewResponse["sessionsFit"]>) {
  const rest = total - fit === 1 ? "The other one waits" : "The rest wait";
  return `${fit} of ${total} sessions ${fit === 1 ? "fits" : "fit"} your organisation's limit ${limitPeriodWords(from)}. ${rest} until the limit is renewed or raised.`;
}

/** #777 §C — pre-checkout overage warning for the selected sponsoring org. */
function OverageWarning({
  organizationId,
  organizationName,
  order,
}: {
  organizationId: string;
  organizationName: string;
  order: QuotedOrder;
}) {
  const { data } = useQuery(checkoutPreviewQuery(organizationId, order));

  if (!data?.applicable) return null;

  if (data.sessionsFit && data.willExceedCap && !data.willBlock) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
        <span className="text-amber-900">
          {sessionsFitSentence(data.sessionsFit)}
        </span>
      </div>
    );
  }

  if (data.willBlock) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm">
        <Ban className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
        <span className="text-rose-900">
          This booking exceeds {organizationName}&apos;s covered allocation and
          can&apos;t be billed to the organization. Pay with your card, or ask
          your admin to raise the program cap.
        </span>
      </div>
    );
  }

  if (data.willExceedCap && data.marginalPaise > 0) {
    // marginalPaise is the GST-inclusive total the payer will owe.
    const total = `${inr(data.marginalPaise)} (incl. GST)`;
    if (data.chargeTo === "MEMBER") {
      return (
        <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div className="space-y-1 text-amber-950">
            <p className="font-medium">You pay {total} of this</p>
            <p className="text-xs text-amber-900 leading-relaxed">
              This booking goes over what {data.programName ?? organizationName}{" "}
              covers for you. Your organisation pays the rest. We send you a
              link to pay <strong>{total}</strong> by card or UPI after you
              book.
            </p>
          </div>
        </div>
      );
    }
    return (
      <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
        <span className="text-amber-900">
          This exceeds your covered allocation — {total} will be billed to{" "}
          {organizationName} as an overage charge.
        </span>
      </div>
    );
  }

  return null;
}

/**
 * #1430 — non-blocking consent pre-flight. `handleCheckout` already fails
 * closed on a missing SESSION_BOOKING consent artifact for the booking
 * member, so this is a heads-up, not a gate: the server stays the
 * authoritative check, this just stops the surprise at pay time.
 */
function ConsentPreflightNotice({
  organizationId,
}: {
  organizationId: string;
}) {
  const { data: session } = useSession();
  const consentHref = session?.user ? dataConsentHref(session.user) : null;
  const { data } = useQuery<{ hasConsent: boolean }>({
    queryKey: ["checkout-consent-preview", organizationId],
    queryFn: async () => {
      const res = await fetch(
        `/api/organizations/${organizationId}/checkout/consent-preview`,
      );
      if (!res.ok) throw new Error("consent preview failed");
      return res.json();
    },
    staleTime: 30_000,
    retry: false,
  });

  if (!data || data.hasConsent) return null;

  return (
    <div className="flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm">
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-600" />
      <span className="text-blue-900">
        Your organisation needs your permission to book or pay for sessions on
        your behalf. You can give it in{" "}
        {consentHref ? (
          <Link href={consentHref} className="font-medium underline">
            Settings › Account › Data consent
          </Link>
        ) : (
          "Settings › Account › Data consent"
        )}
        .
      </span>
    </div>
  );
}

/**
 * Payer selector for checkout pages. Shows "Pay personally" vs "Bill to
 * [org name]" when the user has org memberships. Self-hides for users
 * with no org affiliations (B2C users).
 *
 * Each org option renders a funding-source-aware subtitle so the learner
 * knows what picking that org actually costs them before they confirm:
 *   - PERSONAL → "You pay — the org is tagged for reporting only"
 *   - WALLET   → "Wallet: ₹X remaining" (#752 — "Credits" overloaded wallet
 *     balance with CREDIT_POOL metering; the value shown is wallet balance)
 *   - INVOICE  → "Added to the org's monthly invoice"
 *   - LICENSE  → "Free — covered by the org's enterprise license"
 *
 * An org that checkout would refuse for this plan (no covering programme, no
 * session of a mentorship within its limit, or org billing unavailable) is
 * shown disabled with checkout's own sentence.
 *
 * The membership shape comes straight from lib/auth.ts customSession;
 * there are no `as` casts here — the Session type already carries the
 * narrowed FundingSource via z.infer on the Prisma enum.
 */
export function OrgPayerSelector({
  selectedOrganizationId,
  onSelect,
  ...order
}: OrgPayerSelectorProps) {
  const { planType, planId } = order;
  const { data: session } = useSession();
  const memberships = session?.user?.organizationMemberships ?? [];
  const reasonIdPrefix = useId();

  // Only render the selector when the user has at least one org that can
  // actually sponsor (canSponsor=true). A pure HOST membership wouldn't
  // let the learner book through the org anyway, so showing it here
  // would be misleading.
  const sponsoringMemberships = memberships.filter((m) => m.canSponsor);

  // Checkout's own refusal for each organisation; one it would refuse is never selectable.
  const previews = useQueries({
    queries: sponsoringMemberships.map((m) =>
      checkoutPreviewQuery(m.organizationId, order),
    ),
  });
  // A failed refresh keeps its last data; only a preview that answered now refuses.
  const refusalFor = (organizationId: string) => {
    const preview =
      previews[
        sponsoringMemberships.findIndex(
          (m) => m.organizationId === organizationId,
        )
      ];
    return preview?.isError ? null : (preview?.data?.fundingRefusal ?? null);
  };
  const selectedIsRefused =
    selectedOrganizationId !== null &&
    refusalFor(selectedOrganizationId) !== null;
  useEffect(() => {
    if (selectedIsRefused) onSelect(null);
  }, [selectedIsRefused, onSelect]);

  if (sponsoringMemberships.length === 0) return null;

  const selectedMembership = sponsoringMemberships.find(
    (m) => m.organizationId === selectedOrganizationId,
  );

  return (
    <div className="space-y-3">
      <p className="text-sm font-medium text-muted-foreground">
        Who is paying?
      </p>

      {/* Personal payment option */}
      <button
        type="button"
        onClick={() => onSelect(null)}
        className={`w-full flex items-center gap-3 p-3 rounded-lg border text-left transition-colors ${
          selectedOrganizationId === null
            ? "border-foreground bg-muted ring-1 ring-foreground"
            : "border-border hover:border-muted-foreground/40"
        }`}
      >
        <div className="w-8 h-8 rounded-md bg-muted flex items-center justify-center shrink-0">
          <CreditCard className="w-4 h-4 text-muted-foreground" />
        </div>
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            Pay with your card
          </p>
          <p className="text-xs text-muted-foreground/70">Personal payment</p>
        </div>
      </button>

      {/* Org payment options */}
      {sponsoringMemberships.map((m) => {
        const isSelected = selectedOrganizationId === m.organizationId;
        const refusal = refusalFor(m.organizationId);
        const titleId = `${reasonIdPrefix}-${m.organizationId}-title`;
        const reasonId = `${reasonIdPrefix}-${m.organizationId}-reason`;
        let rowState = "border-border hover:border-muted-foreground/40";
        if (refusal) rowState = "border-border cursor-not-allowed";
        else if (isSelected)
          rowState = "border-foreground bg-muted ring-1 ring-foreground";
        // A refused row stays focusable so its reason is announced; it never selects.
        return (
          <button
            key={m.organizationId}
            type="button"
            aria-disabled={refusal ? true : undefined}
            aria-labelledby={refusal ? titleId : undefined}
            aria-describedby={refusal ? reasonId : undefined}
            onClick={() => {
              if (!refusal) onSelect(m.organizationId);
            }}
            className={`w-full flex items-center gap-3 p-3 rounded-lg border text-left transition-colors ${rowState}`}
          >
            <div className="w-8 h-8 rounded-md bg-muted flex items-center justify-center overflow-hidden shrink-0">
              {m.organizationLogo ? (
                <Image
                  src={m.organizationLogo}
                  alt={m.organizationName}
                  width={32}
                  height={32}
                  className="w-full h-full object-cover"
                />
              ) : (
                <Building2 className="w-4 h-4 text-muted-foreground" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <p
                id={titleId}
                className="text-sm font-medium text-foreground truncate"
              >
                Bill to {m.organizationName}
              </p>
              {refusal ? (
                <p
                  id={reasonId}
                  className="text-xs mt-0.5 text-muted-foreground"
                >
                  {refusal.message}
                </p>
              ) : (
                <p className="text-xs mt-0.5 truncate">{renderSubtitle(m)}</p>
              )}
            </div>
          </button>
        );
      })}

      {/* An org with no billing account cannot pay, so no payer is named. */}
      {(!selectedMembership || selectedMembership.fundingSource !== null) && (
        <p className="text-xs text-muted-foreground">
          {payerSentence(
            selectedMembership &&
              selectedMembership.fundingSource !== "PERSONAL"
              ? "ORG"
              : "SELF",
            selectedMembership?.organizationName ?? null,
          )}
          .
        </p>
      )}

      {selectedMembership?.fundingSource === "PERSONAL" && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/90 p-3 text-xs text-amber-950">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
          <div className="space-y-0.5 leading-relaxed">
            <p className="font-medium">
              Personal Card + Reimbursement Tracking (
              {selectedMembership.organizationName})
            </p>
            <p className="text-amber-900">
              You pay 100% with your personal card or UPI at checkout. Your
              booking receipt is automatically logged in{" "}
              {selectedMembership.organizationName}&apos;s Member Spend report
              for off-platform expense reimbursement.
            </p>
          </div>
        </div>
      )}

      {selectedOrganizationId && selectedMembership && planType && planId && (
        <OverageWarning
          organizationId={selectedOrganizationId}
          organizationName={selectedMembership.organizationName}
          order={order}
        />
      )}

      {/* #1430 — consent pre-flight, non-blocking. */}
      {selectedOrganizationId && (
        <ConsentPreflightNotice organizationId={selectedOrganizationId} />
      )}

      {selectedOrganizationId && (
        <p className="text-xs text-amber-600">
          Referral credits cannot be used for org-funded bookings.
        </p>
      )}
    </div>
  );
}

/**
 * Derive the cost-aware subtitle from the membership payload. Returns a
 * ReactNode because wallet + "no funding source" cases want coloured
 * numbers, while the rest are plain text.
 */
function renderSubtitle(m: {
  fundingSource: import("@prisma/client").FundingSource | null;
  walletBalancePaise: number | null;
}): React.ReactNode {
  switch (m.fundingSource) {
    case "WALLET": {
      const paise = m.walletBalancePaise ?? 0;
      return (
        <span
          className={paise === 0 ? "text-red-500" : "text-muted-foreground"}
        >
          Wallet: ₹{(paise / 100).toLocaleString("en-IN")} remaining
        </span>
      );
    }
    case "INVOICE":
      return (
        <span className="text-muted-foreground">
          Added to org&apos;s monthly invoice
        </span>
      );
    case "LICENSE":
      return (
        <span className="text-emerald-600">
          Free — covered by enterprise license
        </span>
      );
    case "PERSONAL":
      return (
        <span className="text-muted-foreground">
          You pay — org receives the report
        </span>
      );
    case null:
      // No billing account attached — org was set up without one, or it
      // was deleted. Default to a neutral label; server-side will reject
      // the org-funded checkout on validation.
      return (
        <span className="text-muted-foreground">Organization billing</span>
      );
  }
}
