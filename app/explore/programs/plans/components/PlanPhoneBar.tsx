"use client";

import type { ReactNode } from "react";

import { PhoneBar } from "@/components/explore/details/PhoneBar";

/** The registration panel's price and action on a phone; the action leads back to the panel, which knows every state. */
export function PlanPhoneBar({
  panelId,
  price,
  note,
  action,
  disabled = false,
}: Readonly<{
  panelId: string;
  price: ReactNode;
  note: string;
  action: string;
  disabled?: boolean;
}>) {
  const goToPanel = () => {
    const panel = document.getElementById(panelId);
    panel?.scrollIntoView({ block: "start" });
    const action =
      panel?.querySelector<HTMLElement>("[data-panel-action]") ??
      panel?.querySelector<HTMLElement>("button:not(:disabled)");
    action?.focus({ preventScroll: true });
  };
  return (
    <PhoneBar
      panelId={panelId}
      price={price}
      note={note}
      label={action}
      onAction={disabled ? undefined : goToPanel}
    />
  );
}
