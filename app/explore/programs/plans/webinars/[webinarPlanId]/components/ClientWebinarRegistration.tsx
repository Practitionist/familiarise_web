"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, useEffect, useMemo } from "react";
import { useSession } from "@/lib/auth-client";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CheckCircle } from "lucide-react";
import { useBuyerPrice } from "@/components/pricing/BuyerPriceProvider";
import { formatInViewerZone, UTC_ZONE } from "@/lib/time/viewer-zone";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { eventCapacityFromCount } from "@/lib/events/capacity";
import type { TSessionStatus } from "../types";
import { FreeCancellationLine } from "@/components/events/FreeCancellationLine";
import { GroupSessionDisclosure } from "@/components/booking/GroupSessionDisclosure";
import { BuyerBusyHint } from "@/app/checkout/plans/components/BuyerBusyHint";
import { NotifyMeButton } from "@/components/booking/NotifyMeButton";
import { useRefreshOnViewerChange } from "@/hooks/useRefreshOnViewerChange";

type ClientWebinarRegistrationProps = {
  webinarPlanId: string; // The WebinarPlan ID (for URL path)
  webinarId?: string; // The actual Webinar instance ID (for eventId query param)
  pricePaise: number;
  currency?: string | null;
  nextSessionDate?: Date;
  sessionStatus: TSessionStatus;
  /** The signed-in viewer holds a seat; read by the server, never the shared payload. */
  isRegistered: boolean;
  /** The viewer is on the notify-me list; read by the server. */
  isWaiting: boolean;
  /** Who the server rendered for. */
  viewerUserId: string | null;
  /** The host takes a notify-me list when the session sells out. */
  waitlistEnabled: boolean;
  /** Seats taken, host excluded. */
  seatsTaken: number;
  /** Plan default; the instance may override it. */
  maxParticipants?: number;
  /** Per-instance capacity override; null inherits the plan's value. */
  instanceMaxParticipants?: number | null;
  /** #1780 — the plan's free-cancellation window (null → 24 h). */
  refundWindowHours?: number | null;
};

export function ClientWebinarRegistration({
  webinarPlanId,
  webinarId,
  pricePaise,
  currency: _currency,
  nextSessionDate,
  sessionStatus,
  isRegistered,
  isWaiting,
  viewerUserId,
  waitlistEnabled,
  seatsTaken,
  maxParticipants = 100,
  instanceMaxParticipants,
  refundWindowHours,
}: ClientWebinarRegistrationProps) {
  const { data: session } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { formatBuyerPriceLabel } = useBuyerPrice();
  useRefreshOnViewerChange(viewerUserId);

  // Defer auth + timezone until after hydration to avoid mismatch
  const [hasMounted, setHasMounted] = useState(false);
  const [browserZone, setBrowserZone] = useState<string | null>(null);
  useEffect(() => {
    setHasMounted(true);
    setBrowserZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
  }, []);
  // The zone the free-cancellation line prints in, so both lines read alike.
  const viewer = useViewerZone(browserZone);
  const sessionZone = hasMounted ? viewer.zone : UTC_ZONE;

  const isLoggedIn = hasMounted && !!session?.user;
  const isAlreadyRegistered = isLoggedIn && isRegistered;

  const capacity = eventCapacityFromCount({
    instance: { maxParticipants: instanceMaxParticipants ?? null },
    plan: { maxParticipants },
    taken: seatsTaken,
  });
  const isFull = capacity.isFull;
  // A waiter keeps a way to leave after a seat opens and the card stops reading full.
  const canJoin = isFull && waitlistEnabled && sessionStatus === "Upcoming";
  const notifyMe =
    webinarId && (canJoin || isWaiting) ? (
      <NotifyMeButton
        kind="WEBINAR"
        eventId={webinarId}
        waiting={isWaiting}
        signedIn={isLoggedIn}
      />
    ) : null;

  // Only checkout-able when the session is upcoming, a webinar instance
  // exists, and there's still room — a sold-out webinar falls back to the
  // page so the visitor sees the sold-out state rather than a dead checkout.
  // Hoisted so the register CTA can render as a prefetchable <Link> when
  // truthy; the handler below stays as the router.push fallback.
  const checkoutUrl = useMemo(
    () =>
      sessionStatus === "Upcoming" && webinarId && !isFull
        ? `/checkout/plans/webinar/${webinarPlanId}?eventId=${webinarId}`
        : null,
    [sessionStatus, webinarId, isFull, webinarPlanId],
  );

  // Preserve the next step as a RELATIVE callbackUrl (the sign-in page drops
  // absolute URLs) — checkout when registerable, else this page — so a
  // first-timer lands there after auth + onboarding.
  const signInHref = useMemo(() => {
    const search = searchParams?.toString();
    const returnTo = checkoutUrl ?? `${pathname}${search ? `?${search}` : ""}`;
    return `/auth/signin?callbackUrl=${encodeURIComponent(returnTo)}`;
  }, [checkoutUrl, pathname, searchParams]);

  const handleRegistration = () => {
    if (!isLoggedIn) {
      router.push(signInHref);
      return;
    }
    if (checkoutUrl) {
      router.push(checkoutUrl);
    }
  };

  let sessionInfoText: string;
  if (nextSessionDate) {
    const formattedDate = formatInViewerZone(
      new Date(nextSessionDate),
      sessionZone,
      "MMMM d, yyyy 'at' h:mm a zzz",
    );
    if (sessionStatus === "Completed") {
      sessionInfoText = `Session ended: ${formattedDate}`;
    } else if (sessionStatus === "Happening Now") {
      sessionInfoText = `Session started: ${formattedDate}`;
    } else if (sessionStatus === "Upcoming") {
      sessionInfoText = `Next session: ${formattedDate}`;
    } else {
      // "To be announced" but has a nextSessionDate (edge case) or other unhandled status
      sessionInfoText = `Scheduled: ${formattedDate}`;
    }
  } else if (sessionStatus === "Completed") {
    sessionInfoText = "This webinar has ended.";
  } else if (sessionStatus === "Happening Now") {
    sessionInfoText = "This webinar is currently in progress.";
  } else {
    // Fallback for !nextSessionDate and status is "Upcoming" or "To be announced"
    sessionInfoText = "Session time to be announced.";
  }

  // Logic for buttonText and buttonDisabled
  let buttonText =
    pricePaise > 0
      ? `Pay ${formatBuyerPriceLabel(pricePaise)} & Register Now`
      : "Register Now";
  let buttonDisabled = false;

  if (sessionStatus === "Completed") {
    buttonText = "Session Ended";
    buttonDisabled = true;
  } else if (sessionStatus === "Happening Now") {
    buttonText = "Session in Progress";
    buttonDisabled = true;
  } else if (sessionStatus === "To be announced" || !webinarId) {
    // Disable registration when no session is scheduled or no webinar instance exists
    buttonText = "Registration Opening Soon";
    buttonDisabled = true;
  }

  if (!isLoggedIn) {
    // For non-logged in users, the button primarily serves to redirect to sign-in.
    // We can still reflect the session status in the button text and disable it if not upcoming.
    let signInButtonText = "Sign in to Register";
    let signInButtonDisabled = false;

    if (sessionStatus === "Completed") {
      signInButtonText = "Session Ended";
      signInButtonDisabled = true;
    } else if (sessionStatus === "Happening Now") {
      signInButtonText = "Session in Progress";
      signInButtonDisabled = true;
    } else if (sessionStatus === "To be announced" || !webinarId) {
      signInButtonText = "Registration Opening Soon";
      signInButtonDisabled = true;
    } else if (isFull) {
      // Sending a signed-out visitor through sign-in only to meet a sold-out
      // card is a wasted round trip; say so up front.
      signInButtonText = "Sold out";
      signInButtonDisabled = true;
    }

    return (
      <Card>
        <CardHeader>
          <CardTitle>Webinar Registration</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground mb-4">
            {sessionInfoText} {/* Show current session status info */}
          </p>
          {isFull && (
            <Badge
              variant="secondary"
              className="mb-4 bg-amber-100 text-amber-800"
            >
              Sold out — all {capacity.max} seats taken
            </Badge>
          )}
          {!signInButtonDisabled && (
            <p className="text-muted-foreground mb-4">
              Please sign in to register for this webinar.
            </p>
          )}
          {notifyMe ?? (
            <Button
              onClick={handleRegistration} // This redirects to sign-in
              className="w-full bg-primary hover:bg-primary/90 text-primary-foreground"
              disabled={signInButtonDisabled}
            >
              {signInButtonText}
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  // Show "Already Registered" state for logged-in users who are already registered
  if (isAlreadyRegistered) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Webinar Registration</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-2 mb-4">
            <CheckCircle className="h-5 w-5 text-green-600" />
            <Badge className="bg-green-100 text-green-800 border-green-300">
              Already Registered
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground mb-4">
            {sessionInfoText}
          </p>
          <p className="text-sm text-muted-foreground">
            Check your email for webinar details and join link.
          </p>
        </CardContent>
      </Card>
    );
  }

  // Sold out: registration is closed, and the notify-me list (when the host
  // takes one) tells every waiter at once when a seat frees.
  if (isFull && isLoggedIn && !isAlreadyRegistered) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Webinar Registration</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground mb-4">
            {sessionInfoText}
          </p>
          <Badge
            variant="secondary"
            className="mb-4 bg-amber-100 text-amber-800"
          >
            Sold out — all {capacity.max} seats taken
          </Badge>
          <p className="text-sm text-muted-foreground">
            {notifyMe
              ? "Registration for this session is closed. Ask to be notified and we will tell you the moment a seat opens; the first to pay gets it."
              : "Registration for this session is closed. Check back in case the host opens more seats, or browse the other sessions on this plan."}
          </p>
        </CardContent>
        <CardFooter>
          {notifyMe ?? (
            <Button className="w-full" disabled>
              Sold out
            </Button>
          )}
        </CardFooter>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Webinar Registration</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="text-sm text-muted-foreground mb-4">{sessionInfoText}</p>
        {sessionStatus === "Upcoming" && (
          <FreeCancellationLine
            startsAt={nextSessionDate}
            windowHours={refundWindowHours}
          />
        )}
        {checkoutUrl && webinarId && (
          <div className="mt-3">
            <BuyerBusyHint
              appointmentType="WEBINAR"
              planId={webinarPlanId}
              eventId={webinarId}
              zone={sessionZone}
            />
          </div>
        )}
        <GroupSessionDisclosure className="mt-2" />
      </CardContent>
      <CardFooter className="flex flex-col gap-2">
        {checkoutUrl && !buttonDisabled ? (
          <Button
            asChild
            className="w-full bg-primary hover:bg-primary/90 text-primary-foreground"
          >
            <Link href={checkoutUrl} prefetch>
              {buttonText}
            </Link>
          </Button>
        ) : (
          <Button
            onClick={handleRegistration}
            className="w-full bg-primary hover:bg-primary/90 text-primary-foreground"
            disabled={buttonDisabled}
          >
            {buttonText}
          </Button>
        )}
        {isWaiting && notifyMe}
      </CardFooter>
    </Card>
  );
}
