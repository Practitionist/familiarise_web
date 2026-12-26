"use client";

import { APPOINTMENTS_HREF } from "./booking-links";
import { roomButton, RoomPage, Spinner } from "./ui";

/** Live video needs this person's data-processing consent before the join route admits them. */
export function ConsentGate({
  message,
  error,
  isGranting,
  onGrant,
}: Readonly<{
  message: string;
  error: string | null;
  isGranting: boolean;
  onGrant: () => void;
}>) {
  return (
    <RoomPage
      testId="stream-consent-prompt"
      title="We need your yes for live video."
      back={{ href: APPOINTMENTS_HREF, label: "Back to your appointments" }}
      actions={
        <>
          <button
            type="button"
            onClick={onGrant}
            disabled={isGranting}
            data-testid="grant-stream-consent-button"
            className={roomButton("main")}
          >
            {isGranting && <Spinner />}
            {isGranting ? "Saving…" : "Agree and continue"}
          </button>
          <a href={APPOINTMENTS_HREF} className={roomButton("ghost")}>
            Not now
          </a>
        </>
      }
    >
      <p>{message}</p>
      <p>
        Under India&apos;s DPDP Act, we need your consent to process live video,
        audio, and session metadata via our real-time media provider so you can
        join this session.
      </p>
      {error && (
        <p role="alert" className="font-semibold text-red-300">
          {error}
        </p>
      )}
    </RoomPage>
  );
}
