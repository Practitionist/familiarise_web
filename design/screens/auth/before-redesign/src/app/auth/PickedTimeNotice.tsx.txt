"use client";

import Link from "next/link";

import { useTimezone } from "@/hooks/useTimezone";
import type { PickedTimeReturn } from "@/lib/navigation/auth-return";
import { timeRange } from "@/lib/time/time-range";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

/** The time a visitor picked before the auth wall, with a way back to change it. */
export function PickedTimeNotice({
  picked,
}: Readonly<{ picked: PickedTimeReturn }>) {
  const { timezone } = useTimezone();
  return (
    <div className="mb-4 rounded-md border border-emerald-600/60 bg-emerald-900/30 p-3 text-sm text-emerald-300">
      {timezone && (
        <p className="font-medium">
          Your time:{" "}
          {formatInViewerZone(picked.startsAt, timezone, "EEE, d MMM")},{" "}
          {timeRange(picked.startsAt, picked.endsAt, timezone, { named: true })}
        </p>
      )}
      <p>
        It isn&apos;t held while you sign in, so we check it again before you
        continue.
      </p>
      <Link
        href={picked.href}
        className="mt-1 inline-block font-medium text-white underline underline-offset-4"
      >
        Change time
      </Link>
    </div>
  );
}
