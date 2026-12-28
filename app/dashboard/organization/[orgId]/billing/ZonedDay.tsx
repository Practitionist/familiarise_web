"use client";

import { useZonedFormat } from "@/lib/time/zoned-format";

/** A moment (a payment, a wallet entry) in the profile zone the org layout pins; invoice dates are India days. */
export function ZonedDay({
  at,
  withTime = false,
}: Readonly<{ at: string; withTime?: boolean }>) {
  const format = useZonedFormat();
  return <>{format(at, withTime ? "d MMMM yyyy, h:mm a" : "d MMMM yyyy")}</>;
}
