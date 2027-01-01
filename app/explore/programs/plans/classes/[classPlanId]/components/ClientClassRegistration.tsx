"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useEffect } from "react";
import { useSession } from "@/lib/auth-client";
import { DetailsPanel } from "@/components/explore/details/DetailsFrame";
import { ClassPlanProgram } from "@/lib/explore/programs";
import {
  BuyerPrice,
  useBuyerPrice,
} from "@/components/pricing/BuyerPriceProvider";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { eventCapacityFromCount } from "@/lib/events/capacity";
import { CLASS_LEAVE_RULE } from "@/lib/payments/operations/cancellation-policy";
import type { BatchCard } from "@/lib/booking/batch-cards";
import { GroupSessionDisclosure } from "@/components/booking/GroupSessionDisclosure";
import { BuyerBusyHint } from "@/app/checkout/plans/components/BuyerBusyHint";
import { NotifyMeButton } from "@/components/booking/NotifyMeButton";
import { useRefreshOnViewerChange } from "@/hooks/useRefreshOnViewerChange";
import { PRIMARY, TEXT_LINK } from "@/components/explore/details/styles";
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
import type { RefusedSeat, UnfinishedSeat } from "@/lib/data/viewer-seats";

/** "8 sessions · 3 seats left"; a late joiner is told how many are left. */
function saleLine({ enrolment, seatsLeft }: BatchCard): string {
  const seats = `${seatsLeft} ${seatsLeft === 1 ? "seat" : "seats"} left`;
  if (enrolment.state !== "open") return seats;
  const { N, remaining, isLateJoin } = enrolment;
  const sessions = isLateJoin
    ? `${remaining} of ${N} sessions left`
    : `${N} ${N === 1 ? "session" : "sessions"}`;
  return `${sessions} · ${seats}`;
}

type ClientClassRegistrationProps = {
  readonly plan: ClassPlanProgram;
  maxParticipants?: number;
  /** Batches' appointments the signed-in viewer is enrolled in; read by the server. */
  enrolledAppointmentIds: readonly string[];
  /** The viewer's seats whose payment is still open; read by the server. */
  unfinishedSeats?: readonly UnfinishedSeat[];
  /** The batches checkout would not sell the viewer again; read by the server. */
  refusedSeats?: readonly RefusedSeat[];
  /** Batches' appointments the viewer is on the notify-me list of; read by the server. */
  waitingAppointmentIds: readonly string[];
  /** Who the server rendered for. */
  viewerUserId: string | null;
  /** The host takes a notify-me list when a batch sells out. */
  waitlistEnabled: boolean;
  /** #1819 — the batch this card sells: the first joinable one, else the first. */
  batch?: BatchCard;
  /** The zone the rest of the page prints in. */
  zone: string;
  /** Every batch still on sale or running, for the batch choice; absent when the page offers none. */
  batches?: readonly BatchCard[];
  onSelectBatch?: (classId: string) => void;
};

const PANEL_ID = "join";

/** The radios that choose which batch the panel sells. */
function BatchChoice({
  batches,
  selected,
  zone,
  pricePaise,
  onSelect,
}: Readonly<{
  batches: readonly BatchCard[];
  selected: string | undefined;
  zone: string;
  pricePaise: number;
  onSelect: (classId: string) => void;
}>) {
  return (
    <fieldset className="mt-4">
      <legend className="mb-1.5 font-bold">Pick a batch</legend>
      {batches.map((card) => {
        const starts = card.startsAt
          ? `${card.phase === "running" ? "Running since" : "Starts"} ${formatInViewerZone(card.startsAt, zone, "d MMM")}`
          : "Dates to be announced";
        const seats = card.isFull
          ? "Sold out"
          : `${card.seatsLeft} ${card.seatsLeft === 1 ? "seat" : "seats"} left`;
        return (
          <label
            key={card.classId}
            className="flex min-h-[3.875rem] cursor-pointer items-center gap-3 border-t-[1.5px] border-page-line py-2"
          >
            <input
              type="radio"
              name="batch"
              checked={card.classId === selected}
              onChange={() => onSelect(card.classId)}
              className="h-[1.375rem] w-[1.375rem] flex-none accent-page-deep"
            />
            <span className="min-w-0 flex-1">
              {starts}
              <span className="block text-sm">{seats}</span>
            </span>
            <b className="whitespace-nowrap">
              <BuyerPrice
                paise={
                  card.enrolment.state === "open"
                    ? card.enrolment.basePaise
                    : pricePaise
                }
              />
            </b>
          </label>
        );
      })}
    </fieldset>
  );
}

export function ClientClassRegistration({
  plan,
  maxParticipants,
  enrolledAppointmentIds,
  unfinishedSeats,
  refusedSeats,
  waitingAppointmentIds,
  viewerUserId,
  waitlistEnabled,
  batch,
  zone,
  batches = [],
  onSelectBatch,
}: ClientClassRegistrationProps) {
  const { id: classId, pricePaise, classes } = plan;
  const batchClass =
    classes?.find((c) => c.id === batch?.classId) ?? classes?.[0];
  const startDate = batch?.startsAt ?? batchClass?.schedulingPeriodStartsAt;
  const { data: session } = useSession();
  const router = useRouter();
  const { formatBuyerPriceLabel } = useBuyerPrice();
  useRefreshOnViewerChange(viewerUserId);

  // Defer auth until after hydration to avoid mismatch
  const [hasMounted, setHasMounted] = useState(false);
  useEffect(() => {
    setHasMounted(true);
  }, []);

  const isLoggedIn = hasMounted && !!session?.user;

  // Enrolled in any batch of this listing (one wrapper per batch).
  const isAlreadyEnrolled =
    isLoggedIn &&
    (classes ?? []).some(
      (c) =>
        !!c.appointment && enrolledAppointmentIds.includes(c.appointment.id),
    );

  // Capacity comes from the class instance when it sets one, else the plan.
  const capacity = eventCapacityFromCount({
    instance: { maxParticipants: batchClass?.maxParticipants ?? null },
    plan: { maxParticipants: maxParticipants ?? plan.maxParticipants ?? 100 },
    taken: batchClass?.appointment?._count?.participants ?? 0,
  });
  const isFull = capacity.isFull;
  const batchAppointmentId = batchClass?.appointment?.id;
  const unfinishedSeat = isLoggedIn
    ? unfinishedSeats?.find((seat) => seat.appointmentId === batchAppointmentId)
    : undefined;
  const refusal = isLoggedIn
    ? refusedSeats?.find((seat) => seat.appointmentId === batchAppointmentId)
    : undefined;
  const isWaiting =
    !!batchAppointmentId && waitingAppointmentIds.includes(batchAppointmentId);
  // A waiter keeps a way to leave after a seat opens and the card stops reading full.
  const awaitsDates = batch?.awaitsDates ?? false;
  const canJoin =
    awaitsDates ||
    (waitlistEnabled &&
      isFull &&
      batch?.enrolment.state === "open" &&
      batch.phase !== "completed");
  const firstTo = pricePaise > 0 ? "pay" : "register";
  const notifyMe =
    batchClass && batchAppointmentId && (canJoin || isWaiting) ? (
      <NotifyMeButton
        kind="CLASS"
        eventId={batchClass.id}
        waiting={isWaiting}
        until={awaitsDates ? "dates" : "seat"}
        signedIn={isLoggedIn}
        isFree={pricePaise === 0}
      />
    ) : null;
  // #1819 — a batch past its host's cutoff, or finished, is not for sale.
  const isClosed = !!batch && !batch.canEnrol && !isFull;
  const payPaise =
    batch?.enrolment.state === "open" ? batch.enrolment.basePaise : pricePaise;

  const checkoutUrl = batch
    ? `/checkout/plans/class/${classId}?eventId=${batch.classId}`
    : `/checkout/plans/class/${classId}`;
  // Preserve the checkout destination as a RELATIVE callbackUrl (the sign-in
  // page drops absolute URLs) so a first-timer lands on checkout after auth +
  // onboarding.
  const signInHref = `/auth/signin?callbackUrl=${encodeURIComponent(checkoutUrl)}`;

  const handleRegistration = () => {
    if (!isLoggedIn) {
      router.push(signInHref);
      return;
    }
    router.push(checkoutUrl);
  };

  const when = (at: Date | string) =>
    formatInViewerZone(new Date(at), zone, "MMMM d, yyyy 'at' h:mm a zzz");
  let dateLine = "Start date to be announced";
  // A batch already running is sold from its next session, not its first.
  if (batch?.phase === "running" && batch.nextSessionAt) {
    dateLine = `Next session: ${when(batch.nextSessionAt)}`;
  } else if (startDate) dateLine = `Class starts on ${when(startDate)}`;

  const choice = onSelectBatch && batches.length > 1 && (
    // One key in every state of the panel, so the radio being used keeps the focus.
    <BatchChoice
      key="batch-choice"
      batches={batches}
      selected={batch?.classId}
      zone={zone}
      pricePaise={pricePaise}
      onSelect={onSelectBatch}
    />
  );
  const price = (
    <span className={PANEL_PRICE}>
      <BuyerPrice paise={payPaise} />
    </span>
  );
  const seeDates = (
    <a href="#dates" className={TEXT_LINK}>
      See all dates
    </a>
  );
  const onSale = batch?.canEnrol && (
    <p>
      {saleLine(batch)}
      {" · "}
      {seeDates}
    </p>
  );
  const soldOut = isFull && (
    <p className="font-bold">{`Sold out, all ${capacity.max} seats taken`}</p>
  );
  const notifyButton = notifyMe && (
    <div className={NOTIFY_SLOT}>{notifyMe}</div>
  );
  const soldOutButton = (
    <button type="button" className={`${PRIMARY} ${PANEL_ACTION}`} disabled>
      Sold out
    </button>
  );

  const shell = (
    body: React.ReactNode,
    bar: {
      note: string;
      action: string;
      price?: React.ReactNode;
      disabled?: boolean;
    },
  ) => (
    <>
      <DetailsPanel id={PANEL_ID} label="Join this class">
        <h2 className={PANEL_TITLE}>Join this class</h2>
        {body}
        <GroupSessionDisclosure className={PANEL_FINE} />
      </DetailsPanel>
      <PlanPhoneBar
        panelId={PANEL_ID}
        price={bar.price ?? <BuyerPrice paise={payPaise} />}
        note={bar.note}
        action={bar.action}
        disabled={bar.disabled}
      />
    </>
  );
  const seatsNote = batch
    ? `${batch.seatsLeft} ${batch.seatsLeft === 1 ? "seat" : "seats"} left`
    : "Live online class";
  const soldOutBar = {
    note: "Sold out",
    action: notifyMe ? "Notify me" : "Sold out",
    disabled: !notifyMe,
  };
  const leaveRule = pricePaise > 0 && (
    <p className={PANEL_FINE}>{CLASS_LEAVE_RULE}</p>
  );
  const noFee = pricePaise > 0 && (
    <p className={PANEL_FINE}>
      We don’t add a booking fee, and you see the total before you pay.
    </p>
  );

  // Before "sold out" and "closed": the viewer's own held seat counts as taken.
  if (unfinishedSeat && !isAlreadyEnrolled) {
    return shell(
      <>
        <p className="font-bold">{dateLine}</p>
        {price}
        <UnfinishedSeatNotice seat={unfinishedSeat} zone={zone} />
        {choice}
        {leaveRule}
      </>,
      unfinishedSeatBar(unfinishedSeat),
    );
  }

  if (
    refusal &&
    !isAlreadyEnrolled &&
    (batch?.canEnrol || isFull || awaitsDates)
  ) {
    return shell(
      <>
        <p className="font-bold">{dateLine}</p>
        <RefusedSeatNotice reason={refusal.reason} />
        {choice}
      </>,
      REFUSED_SEAT_BAR,
    );
  }

  if (awaitsDates && !isAlreadyEnrolled) {
    return shell(
      <>
        <p className="font-bold">Dates to be announced</p>
        <p>
          You can enrol once every session has a time.
          {notifyMe && " Ask to be told, and we will write to you then."}
        </p>
        {choice}
        {notifyButton}
      </>,
      {
        price: "Soon",
        note: "Dates to be announced",
        action: notifyMe ? "Notify me" : "Opening soon",
        disabled: !notifyMe,
      },
    );
  }

  if (isClosed && !isAlreadyEnrolled) {
    const othersOpen = batches.some((card) => card.canEnrol);
    return shell(
      <>
        <p>
          {othersOpen
            ? "Enrolment for this batch is closed. Pick another batch."
            : "No batch of this class is open for enrolment right now. Check back when the instructor opens seats or schedules the next batch."}
        </p>
        {choice}
        {isWaiting && notifyButton}
        {leaveRule}
      </>,
      { price: "Closed", note: "No open batch", action: "See batches" },
    );
  }

  // Show "Already Enrolled" state for logged-in users who are already enrolled
  if (isAlreadyEnrolled) {
    return shell(
      <>
        <p className="font-bold">✓ Already enrolled</p>
        <p>{dateLine}</p>
        <p className="mt-3">
          You are enrolled in this class. Check your dashboard for session
          details.
        </p>
        <Link
          href="/dashboard"
          data-panel-action
          className={`${PRIMARY} ${PANEL_ACTION}`}
        >
          Go to your dashboard
        </Link>
        {seeDates}
      </>,
      { price: "Enrolled", note: dateLine, action: "Dashboard" },
    );
  }

  if (!isLoggedIn) {
    return shell(
      <>
        <p className="font-bold">{dateLine}</p>
        {price}
        {soldOut}
        {onSale}
        {choice}
        {notifyButton ||
          (isFull ? (
            soldOutButton
          ) : (
            <button
              type="button"
              data-panel-action
              onClick={handleRegistration}
              className={`${PRIMARY} ${PANEL_ACTION}`}
            >
              Sign in to Register
            </button>
          ))}
        {!isFull && (
          <p className={PANEL_FINE}>
            Please sign in to register for this class.
          </p>
        )}
        {leaveRule}
        {noFee}
      </>,
      isFull ? soldOutBar : { note: seatsNote, action: "Sign in" },
    );
  }

  // Sold out: enrolment is closed until the host opens more seats.
  if (isFull) {
    return shell(
      <>
        <p className="font-bold">{dateLine}</p>
        {price}
        {soldOut}
        {choice}
        {notifyButton || soldOutButton}
        <p className={PANEL_FINE}>
          {notifyMe
            ? `Enrolment for this batch is closed. Ask to be notified and we will tell you the moment a seat opens; the first to ${firstTo} gets it.`
            : "Enrolment for this class is closed. Check back in case the instructor opens more seats."}
        </p>
        {seeDates}
        {leaveRule}
      </>,
      soldOutBar,
    );
  }

  return shell(
    <>
      <p className="font-bold">{dateLine}</p>
      {price}
      {onSale}
      {choice}
      {batch?.canEnrol && (
        <div className="mt-3 empty:hidden">
          <BuyerBusyHint
            appointmentType="CLASS"
            planId={classId}
            eventId={batch.classId}
            zone={zone}
            many
          />
        </div>
      )}
      <Link
        href={checkoutUrl}
        prefetch
        data-panel-action
        className={`${PRIMARY} ${PANEL_ACTION}`}
      >
        {payPaise > 0
          ? `Pay ${formatBuyerPriceLabel(payPaise)} & Register Now`
          : "Register Now"}
      </Link>
      {isWaiting && notifyButton}
      {leaveRule}
      {noFee}
    </>,
    { note: seatsNote, action: "Register" },
  );
}
