"use client";

import { PANEL_BUTTON, WarmPanel } from "./WarmPanel";

/** A list that could not be read, as opposed to one with nothing in it. */
export function LoadFailed({
  title,
  level,
  onRetry,
  text = "Something went wrong on our side. Please try again in a moment.",
}: Readonly<{
  title: string;
  level?: "h2" | "h3";
  onRetry: () => void;
  text?: string;
}>) {
  return (
    <div role="alert">
      <WarmPanel level={level} title={title} text={text}>
        <button type="button" onClick={onRetry} className={PANEL_BUTTON}>
          Try again
        </button>
      </WarmPanel>
    </div>
  );
}
