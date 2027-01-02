"use client";

import { zoneLabel } from "@/lib/time/viewer-zone";
import { useProvidedZone, useZonedFormat } from "@/lib/time/zoned-format";

/** A moment (a payment, a wallet entry) in the profile zone the org layout pins; invoice dates are India days. */
export function ZonedDay({
  at,
  withTime = false,
}: Readonly<{ at: string; withTime?: boolean }>) {
  const format = useZonedFormat();
  const zone = useProvidedZone();
  if (!withTime) return <>{format(at, "d MMMM yyyy")}</>;
  const label = zone && at ? ` ${zoneLabel(at, zone)}` : "";
  return (
    <>
      {format(at, "d MMMM yyyy, h:mm a")}
      {label}
    </>
  );
}
