"use client";

import Link from "next/link";

import { AUTH_LINK } from "@/components/auth/auth-styles";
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
    <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-[0.9375rem] leading-relaxed text-emerald-950">
      {timezone && (
        <p className="font-bold">
          Your time:{" "}
          {formatInViewerZone(picked.startsAt, timezone, "EEE, d MMM")},{" "}
          {timeRange(picked.startsAt, picked.endsAt, timezone, { named: true })}
        </p>
      )}
      <p>
        It isn&apos;t held while you sign in, so we check it again before you
        continue.
      </p>
      <Link href={picked.href} className={AUTH_LINK}>
        Change time
      </Link>
    </div>
  );
}
