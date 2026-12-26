"use client";

import Link from "next/link";

import { goHref } from "@/lib/dashboard/go";

import { useReopenRoom } from "../hooks/useReopenRoom";
import { bookingSupportHref } from "./booking-links";
import { type PageRow, roomButton, RoomPage, Spinner } from "./ui";

/** How the room came to be over for this person. */
export type CallOutcome = "removed" | "left" | "ended" | "ended-by-me";

interface CallEndedProps {
  outcome: CallOutcome;
  isHost: boolean;
  /** The Stream call id, for reopening. */
  meetingId: string;
  appointmentId: string | null;
  /** The expert's name, for booking them again. */
  expertName: string | null;
  onRejoin?: () => void;
  /** Releases media and goes to the person's dashboard. */
  onReturnHome: () => void;
}

function words(outcome: CallOutcome, isHost: boolean) {
  switch (outcome) {
    case "removed":
      return {
        title: "You were removed from this session.",
        body: "Our support team reviews every removal within 72 hours. You can tell them your side in the request, and the decision appears there too.",
      };
    case "left":
      return {
        title: "You left the call.",
        body: isHost
          ? "The room is still open for the others, and you can come back."
          : "The session is still running, so you can come back.",
      };
    case "ended-by-me":
      return {
        title: "You ended the session.",
        body: "Everyone was disconnected. If you closed it too soon, you can reopen it for a short while.",
      };
    default:
      return isHost
        ? {
            title: "This session has ended.",
            body: "The room is closed. If it was too soon, you can reopen it for a short while.",
          }
        : {
            title: "That’s the end of your session.",
            body: "The room has closed. If the host reopens it, you can join again.",
          };
  }
}

function nextSteps(
  appointmentId: string,
  isHost: boolean,
  expertName: string | null,
): PageRow[] {
  const booking = goHref("auto", `appointments/${appointmentId}`);
  const support: PageRow = {
    label: "Something went wrong?",
    text: "Tell us, and we’ll look at what happened.",
    href: bookingSupportHref(appointmentId, isHost),
  };
  if (isHost) {
    return [
      {
        label: "Open the booking",
        text: "Notes, files and what comes next.",
        href: booking,
      },
      {
        label: "Your recordings",
        text: "A recording shows up here when it is ready.",
        href: `${booking}/recordings`,
      },
      support,
    ];
  }
  const firstName = expertName?.split(" ")[0];
  return [
    {
      label: "Rate this session",
      text: "A few seconds, on the booking.",
      href: booking,
    },
    {
      label: "Files and recording",
      text: "What was shared, and a recording if there is one.",
      href: `${booking}/documents`,
    },
    {
      label: firstName ? `Book ${firstName} again` : "Book again",
      text: "Pick another time from the booking.",
      href: booking,
    },
    support,
  ];
}

/** The page after the call, with what to do next. */
export default function CallEnded({
  outcome,
  isHost,
  meetingId,
  appointmentId,
  expertName,
  onRejoin,
  onReturnHome,
}: Readonly<CallEndedProps>) {
  const { reopenRoom, isReopening, reopenError } = useReopenRoom(meetingId);
  const { title, body } = words(outcome, isHost);
  const removed = outcome === "removed";
  const ended = outcome === "ended" || outcome === "ended-by-me";

  return (
    <RoomPage
      title={title}
      rows={
        appointmentId && !removed
          ? nextSteps(appointmentId, isHost, expertName)
          : undefined
      }
      actions={
        <>
          {removed && appointmentId && (
            <Link
              href={bookingSupportHref(appointmentId, false)}
              className={roomButton("main")}
            >
              See the support request
            </Link>
          )}
          {outcome === "ended" && !isHost && appointmentId && (
            <Link
              href={goHref("auto", `appointments/${appointmentId}`)}
              className={roomButton("main")}
            >
              Open the booking
            </Link>
          )}
          {outcome === "left" && onRejoin && (
            <button
              type="button"
              onClick={onRejoin}
              className={roomButton("main")}
            >
              Join again
            </button>
          )}
          {ended && isHost && (
            <button
              type="button"
              onClick={() => void reopenRoom()}
              disabled={isReopening}
              className={roomButton("main")}
            >
              {isReopening && <Spinner />}
              {isReopening ? "Reopening the room…" : "Reopen the room"}
            </button>
          )}
          {outcome === "ended" && !isHost && onRejoin && (
            <button
              type="button"
              onClick={onRejoin}
              className={roomButton("ghost")}
            >
              Join again
            </button>
          )}
          <button
            type="button"
            onClick={onReturnHome}
            className={roomButton("ghost")}
          >
            Back to your dashboard
          </button>
        </>
      }
    >
      <p>{body}</p>
      {reopenError && (
        <p role="alert" className="font-semibold text-red-300">
          {reopenError}
        </p>
      )}
    </RoomPage>
  );
}
