"use client";

import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";

import { EVENT_WAITLIST_QUERY_KEY } from "@/lib/booking/interest/query-keys";

import { assertOk, NotifyToggleButton } from "./NotifyToggleButton";

export interface NotifyMeButtonProps {
  kind: "WEBINAR" | "CLASS";
  eventId: string;
  /** The server read the viewer's open row on this event's list. */
  waiting: boolean;
  signedIn: boolean;
  /** What the learner waits for: a seat (the default), or a class's dates. */
  until?: "seat" | "dates";
  /** The event costs nothing, so a freed seat goes to the first to register, not to pay. */
  isFree?: boolean;
  /** A small inline button for a batch card instead of a full-width one. */
  compact?: boolean;
}

function signInLabel(
  kind: NotifyMeButtonProps["kind"],
  until: "seat" | "dates",
): string {
  if (until === "dates") return "Sign in to be told the dates";
  return kind === "CLASS"
    ? "Sign in to join this batch's waitlist"
    : "Sign in to join the waitlist";
}

/**
 * "Notify me" on a sold-out webinar or class, or on a class whose dates are
 * not set. Notify-only: nothing is held, so the copy says who gets the seat.
 */
export function NotifyMeButton({
  kind,
  eventId,
  waiting,
  signedIn,
  until = "seat",
  isFree = false,
  compact = false,
}: Readonly<NotifyMeButtonProps>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  return (
    <NotifyToggleButton
      signedIn={signedIn}
      active={waiting}
      compact={compact}
      labels={{
        join:
          until === "dates"
            ? "Notify me when dates are set"
            : "Notify me when a seat opens",
        leave: "You're on the list · Leave",
        signIn: signInLabel(kind, until),
      }}
      eventId={eventId}
      joinToast={{
        title:
          until === "dates"
            ? "We'll tell you when the dates are set"
            : "We'll tell you the moment a seat opens",
        description: `Nothing is held for you. We tell everyone waiting at once, at any hour, and the first to ${isFree ? "register" : "pay"} gets the seat.`,
      }}
      leaveTitle="You left the waitlist"
      request={async (leaving) => {
        const res = await fetch("/api/scheduling/event-waitlist", {
          method: leaving ? "DELETE" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind, eventId }),
        });
        await assertOk(res);
      }}
      onDone={() => {
        void queryClient.invalidateQueries({
          queryKey: EVENT_WAITLIST_QUERY_KEY,
        });
        router.refresh();
      }}
    />
  );
}
