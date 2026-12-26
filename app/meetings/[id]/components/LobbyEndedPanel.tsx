"use client";

import { useReopenRoom } from "../hooks/useReopenRoom";
import { roomButton, Spinner } from "./ui";

interface LobbyEndedPanelProps {
  meetingId: string;
  isHost: boolean;
  /** Re-runs the join flow, which applies the server's end-reason policy. */
  onCheckAgain: () => void;
}

/** Replaces the Join action when the call ends while someone waits in the lobby. */
export function LobbyEndedPanel({
  meetingId,
  isHost,
  onCheckAgain,
}: Readonly<LobbyEndedPanelProps>) {
  const { reopenRoom, isReopening, reopenError } = useReopenRoom(meetingId);

  return (
    <div data-testid="lobby-ended-panel" role="status">
      <h2 className="text-lg font-bold">This room has closed</h2>
      <p className="mt-1.5 text-zinc-700">
        {isHost
          ? "You can reopen it while the session is still within its window."
          : "If the session is still running, check again. You are let back in when the host reopens the room."}
      </p>
      {reopenError && (
        <p className="mt-2 font-semibold text-red-700" role="alert">
          {reopenError}
        </p>
      )}
      <div className="mt-4 grid gap-2">
        {isHost && (
          <button
            type="button"
            onClick={() => void reopenRoom()}
            disabled={isReopening}
            data-testid="lobby-reopen-button"
            className={roomButton("main", "rm-ink text-white")}
          >
            {isReopening && <Spinner />}
            {isReopening ? "Reopening the room…" : "Reopen the room"}
          </button>
        )}
        <button
          type="button"
          onClick={onCheckAgain}
          data-testid="lobby-ended-check-again"
          className={
            isHost
              ? roomButton("ghost", "border-zinc-500 hover:bg-white")
              : roomButton("main", "rm-ink text-white")
          }
        >
          Check again
        </button>
      </div>
    </div>
  );
}
