"use client";

import {
  JOIN_FAILURE_COPY,
  MAX_PROVIDER_AUTO_RETRIES,
  type JoinFailureKind,
} from "../join-failure";
import { APPOINTMENTS_HREF, SUPPORT_HREF } from "./booking-links";
import { roomButton, RoomPage, Spinner } from "./ui";

interface JoinFailureCardProps {
  kind: JoinFailureKind;
  /** The underlying error text, shown beneath the guidance for support. */
  detail?: string;
  /** True while a retry is in flight. */
  isRetrying: boolean;
  /** Automatic retries spent so far; omit where nothing retries by itself. */
  autoRetryCount?: number;
  onRetry: () => void;
  /** `page` fills the viewport; `inline` sits inside the lobby card. */
  variant?: "page" | "inline";
}

/** The designed face for a join that failed for a reason other than a typed refusal. */
export function JoinFailureCard({
  kind,
  detail,
  isRetrying,
  autoRetryCount,
  onRetry,
  variant = "page",
}: Readonly<JoinFailureCardProps>) {
  const copy = JOIN_FAILURE_COPY[kind];
  const inline = variant === "inline";
  const autoRetrying =
    kind === "provider_unavailable" &&
    autoRetryCount !== undefined &&
    autoRetryCount < MAX_PROVIDER_AUTO_RETRIES;
  const retryLabel = kind === "provider_unavailable" ? "Try now" : "Try again";

  const words = (
    <>
      <p>{copy.guidance}</p>
      {kind === "unknown" && detail && <p className="text-sm">{detail}</p>}
      {autoRetrying && (
        <p data-testid="join-failure-auto-retry">
          {isRetrying
            ? "Trying again…"
            : `We’re trying again by ourselves, ${(autoRetryCount ?? 0) + 1} of ${MAX_PROVIDER_AUTO_RETRIES}.`}
        </p>
      )}
    </>
  );
  const retry = (
    <button
      type="button"
      onClick={onRetry}
      disabled={isRetrying}
      data-testid="join-retry"
      className={roomButton("main", inline ? "rm-ink text-white" : undefined)}
    >
      {isRetrying && <Spinner />}
      {isRetrying ? "Trying again…" : retryLabel}
    </button>
  );

  if (inline) {
    return (
      <div
        data-testid="join-failure-card"
        data-failure-kind={kind}
        role="alert"
        className="grid gap-3"
      >
        <h2 className="text-lg font-bold">{copy.title}</h2>
        <div className="space-y-2 text-zinc-700">{words}</div>
        {retry}
      </div>
    );
  }

  return (
    <RoomPage
      testId="join-failure-card"
      failureKind={kind}
      role="alert"
      title={copy.title}
      back={{ href: APPOINTMENTS_HREF, label: "Back to your appointments" }}
      actions={
        <>
          {retry}
          {(kind === "unknown" || kind === "room_full") && (
            <a href={SUPPORT_HREF} className={roomButton("ghost")}>
              Get help
            </a>
          )}
        </>
      }
    >
      {words}
    </RoomPage>
  );
}
