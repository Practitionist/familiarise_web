"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useCall } from "@stream-io/video-react-sdk";
import { ArrowLeft } from "lucide-react";

import { leaveCallAndReleaseMedia } from "@/lib/stream/media-teardown";
import { cn } from "@/utils/tailwind";

import { APPOINTMENTS_HREF } from "./booking-links";
import { FOCUS, Spinner } from "./ui";

/**
 * The way out of the lobby. It releases the camera and microphone before it
 * navigates, through the same teardown as every other exit, and it goes to a
 * named page so it works where the browser has no history.
 */
export function ExitMeetingButton({
  href = APPOINTMENTS_HREF,
  label = "Back to your appointments",
  className,
}: Readonly<{ href?: string; label?: string; className?: string }>) {
  const call = useCall();
  const router = useRouter();
  const [isLeaving, setIsLeaving] = useState(false);
  // The guard is a ref, not the state: state does not update until React
  // re-renders, so two fast clicks would both tear down.
  const leavingRef = useRef(false);

  const handleExit = async () => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    setIsLeaving(true);
    try {
      await leaveCallAndReleaseMedia(call);
    } catch (error) {
      // The person asked to leave; the media path reports its own failures.
      console.warn("Media teardown failed while leaving setup:", error);
    }
    router.push(href);
  };

  return (
    <button
      type="button"
      onClick={handleExit}
      disabled={isLeaving}
      className={cn(
        "inline-flex min-h-11 items-center gap-2 rounded-lg font-bold text-white underline-offset-4 hover:underline disabled:opacity-60",
        FOCUS,
        className,
      )}
    >
      {isLeaving ? <Spinner /> : <ArrowLeft aria-hidden className="h-5 w-5" />}
      {label}
    </button>
  );
}
