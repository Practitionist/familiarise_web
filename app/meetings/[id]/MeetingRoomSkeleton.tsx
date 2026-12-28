import { Loader2 } from "lucide-react";

/** The lobby's shape while the session opens. */
export function MeetingRoomSkeleton() {
  return (
    <main
      aria-busy="true"
      className="rm-page grid min-h-dvh place-items-center p-6 text-white"
    >
      <p
        role="status"
        className="flex items-center gap-3 text-lg font-semibold"
      >
        <Loader2 aria-hidden className="h-6 w-6 animate-spin" />
        Opening your session
      </p>
    </main>
  );
}
