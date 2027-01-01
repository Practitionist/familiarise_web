"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, useEffect, useMemo } from "react";
import { useSession } from "@/lib/auth-client";
import { DetailsPanel } from "@/components/explore/details/DetailsFrame";
import { PRIMARY } from "@/components/explore/details/styles";
import {
  BuyerPrice,
  useBuyerPrice,
} from "@/components/pricing/BuyerPriceProvider";
import { formatInViewerZone, UTC_ZONE } from "@/lib/time/viewer-zone";
import { useViewerZone } from "@/lib/time/use-viewer-zone";
import { eventCapacityFromCount } from "@/lib/events/capacity";
import type { TSessionStatus } from "../types";
import { FreeCancellationLine } from "@/components/events/FreeCancellationLine";
import { GroupSessionDisclosure } from "@/components/booking/GroupSessionDisclosure";
import { BuyerBusyHint } from "@/app/checkout/plans/components/BuyerBusyHint";
import { NotifyMeButton } from "@/components/booking/NotifyMeButton";
import { useRefreshOnViewerChange } from "@/hooks/useRefreshOnViewerChange";
import {
  NOTIFY_SLOT,
  PANEL_ACTION,
  PANEL_FINE,
  PANEL_PRICE,
  PANEL_TITLE,
} from "../../../components/panel";
import { PlanPhoneBar } from "../../../components/PlanPhoneBar";
import {
  UnfinishedSeatNotice,
  unfinishedSeatBar,
} from "../../../components/UnfinishedSeatNotice";
import {
  REFUSED_SEAT_BAR,
  RefusedSeatNotice,
} from "@/app/explore/programs/plans/components/RefusedSeatNotice";
import type { UnfinishedSeat } from "@/lib/data/viewer-seats";

const PANEL_ID = "register";

type ClientWebinarRegistrationProps = {
  webinarPlanId: string; // The WebinarPlan ID (for URL path)
  webinarId?: string; // The actual Webinar instance ID (for eventId query param)
  pricePaise: number;
  currency?: string | null;
  nextSessionDate?: Date;
  sessionStatus: TSessionStatus;
  /** The signed-in viewer is registered; read by the server, never the shared payload. */
  isRegistered: boolean;
  /** The viewer's seat whose payment is still open; read by the server. */
  unfinishedSeat?: UnfinishedSeat | null;
  /** Why checkout would not sell the viewer a seat again; read by the server. */
  seatRefusal?: string | null;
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
  unfinishedSeat,
  seatRefusal,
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
  const firstTo = pricePaise > 0 ? "pay" : "register";
  const notifyMe =
    webinarId && (canJoin || isWaiting) ? (
      <NotifyMeButton
        kind="WEBINAR"
        eventId={webinarId}
        waiting={isWaiting}
        signedIn={isLoggedIn}
        isFree={pricePaise === 0}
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

  const upcoming = sessionStatus === "Upcoming";
  const notifyButton = notifyMe && (
    <div className={NOTIFY_SLOT}>{notifyMe}</div>
  );
  const soldOut = isFull && (
    <p className="font-bold">{`Sold out, all ${capacity.max} seats taken`}</p>
  );
  const showsPrice =
    !isAlreadyRegistered &&
    sessionStatus !== "Completed" &&
    sessionStatus !== "Happening Now";
  const price = showsPrice && (
    <span className={PANEL_PRICE}>
      <BuyerPrice paise={pricePaise} />
    </span>
  );
  const seatsNote =
    upcoming && webinarId && !isFull
      ? `${capacity.remaining} of ${capacity.max} seats left`
      : null;

  const shell = (
    body: React.ReactNode,
    bar: { action: string; note: string; disabled?: boolean },
  ) => (
    <>
      <DetailsPanel id={PANEL_ID} label="Register for this webinar">
        <h2 className={PANEL_TITLE}>Webinar registration</h2>
        <p className="font-bold">{sessionInfoText}</p>
        {price}
        {seatsNote && <p>{seatsNote}</p>}
        {body}
        {/* It reads the plan's window; a seat already held keeps the one it was sold with. */}
        {upcoming && !isAlreadyRegistered && (
          <FreeCancellationLine
            startsAt={nextSessionDate}
            windowHours={refundWindowHours}
            className={PANEL_FINE}
          />
        )}
        {pricePaise > 0 && (
          <p className={PANEL_FINE}>
            If the host cancels, you’re refunded in full.
          </p>
        )}
        <GroupSessionDisclosure className={PANEL_FINE} />
        {pricePaise > 0 && showsPrice && (
          <p className={PANEL_FINE}>
            We don’t add a booking fee, and you see the total before you pay.
          </p>
        )}
      </DetailsPanel>
      <PlanPhoneBar
        panelId={PANEL_ID}
        price={
          isAlreadyRegistered ? "Registered" : <BuyerPrice paise={pricePaise} />
        }
        note={bar.note}
        action={bar.action}
        disabled={bar.disabled}
      />
    </>
  );

  let barNote = seatsNote ?? "Time to be announced";
  let barAction = "Register";
  if (sessionStatus === "Completed") {
    barNote = "This webinar has ended";
    barAction = "Ended";
  } else if (sessionStatus === "Happening Now") {
    barNote = "Live now";
    barAction = "In progress";
  } else if (sessionStatus === "To be announced" || !webinarId) {
    barAction = "Opening soon";
  } else if (isFull) {
    barNote = "Sold out";
    barAction = notifyMe ? "Notify me" : "Sold out";
  }
  const barDisabled =
    sessionStatus !== "Upcoming" || !webinarId || (isFull && !waitlistEnabled);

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

    return shell(
      <>
        {soldOut}
        {notifyButton || (
          <button
            type="button"
            data-panel-action
            onClick={handleRegistration} // This redirects to sign-in
            className={`${PRIMARY} ${PANEL_ACTION}`}
            disabled={signInButtonDisabled}
          >
            {signInButtonText}
          </button>
        )}
        {!signInButtonDisabled && (
          <p className={PANEL_FINE}>
            Please sign in to register for this webinar.
          </p>
        )}
      </>,
      {
        note: barNote,
        action: barAction === "Register" ? "Sign in" : barAction,
        disabled: barDisabled,
      },
    );
  }

  // Show "Already Registered" state for logged-in users who are already registered
  if (isAlreadyRegistered) {
    return shell(
      <>
        <p className="mt-3 font-bold">✓ Already registered</p>
        <Link
          href="/dashboard"
          data-panel-action
          className={`${PRIMARY} ${PANEL_ACTION}`}
        >
          Go to your dashboard
        </Link>
        <p className={PANEL_FINE}>
          Check your email for webinar details and join link. We remind you by
          email and in the app about 24 hours, 1 hour and 15 minutes before.
        </p>
      </>,
      { note: sessionInfoText, action: "Dashboard" },
    );
  }

  // Before "sold out": the viewer's own held seat counts as taken.
  if (upcoming && unfinishedSeat) {
    return shell(
      <UnfinishedSeatNotice seat={unfinishedSeat} zone={sessionZone} />,
      unfinishedSeatBar(unfinishedSeat),
    );
  }

  if (upcoming && seatRefusal) {
    return shell(<RefusedSeatNotice reason={seatRefusal} />, REFUSED_SEAT_BAR);
  }

  // Sold out: registration is closed, and the notify-me list (when the host
  // takes one) tells every waiter at once when a seat frees.
  if (isFull) {
    return shell(
      <>
        {soldOut}
        {notifyButton || (
          <button
            type="button"
            className={`${PRIMARY} ${PANEL_ACTION}`}
            disabled
          >
            Sold out
          </button>
        )}
        <p className={PANEL_FINE}>
          {notifyMe
            ? `Registration for this session is closed. Ask to be notified and we will tell you the moment a seat opens; the first to ${firstTo} gets it.`
            : "Registration for this session is closed. Check back in case the host opens more seats, or browse the other sessions on this plan."}
        </p>
      </>,
      { note: barNote, action: barAction, disabled: barDisabled },
    );
  }

  return shell(
    <>
      {checkoutUrl && webinarId && !buttonDisabled && (
        <div className="mt-3 empty:hidden">
          <BuyerBusyHint
            appointmentType="WEBINAR"
            planId={webinarPlanId}
            eventId={webinarId}
            zone={sessionZone}
          />
        </div>
      )}
      {checkoutUrl && !buttonDisabled ? (
        <Link
          href={checkoutUrl}
          prefetch
          data-panel-action
          className={`${PRIMARY} ${PANEL_ACTION}`}
        >
          {buttonText}
        </Link>
      ) : (
        <button
          type="button"
          data-panel-action
          onClick={handleRegistration}
          className={`${PRIMARY} ${PANEL_ACTION}`}
          disabled={buttonDisabled}
        >
          {buttonText}
        </button>
      )}
      {isWaiting && notifyButton}
    </>,
    { note: barNote, action: barAction, disabled: barDisabled },
  );
}
