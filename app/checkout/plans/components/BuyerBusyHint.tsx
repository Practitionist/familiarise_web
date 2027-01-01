"use client";

import { useMemo, type ComponentProps } from "react";

import { useBuyerClashes } from "../useBuyerClashes";
import { BuyerBusyNotice } from "./BuyerBusyNotice";

/**
 * Checkout's "you are already busy then" on an event's public page. Mount it
 * only for an event the viewer could buy now: it reads their calendar in the
 * browser, so the prerendered page stays the same for everyone.
 */
export function BuyerBusyHint({
  appointmentType,
  planId,
  eventId,
  ...notice
}: Readonly<
  {
    appointmentType: "WEBINAR" | "CLASS";
    planId: string;
    eventId: string;
  } & Omit<ComponentProps<typeof BuyerBusyNotice>, "clashes">
>) {
  const item = useMemo(
    () => ({ appointmentType, planId, eventId }),
    [appointmentType, planId, eventId],
  );
  const { clashes } = useBuyerClashes(item);
  return <BuyerBusyNotice clashes={clashes} {...notice} />;
}
