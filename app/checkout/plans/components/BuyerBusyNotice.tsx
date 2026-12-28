import Link from "next/link";

import { SeatClashConfirm } from "@/components/booking/SeatClashConfirm";
import { goHref } from "@/lib/dashboard/go";
import { timeRange } from "@/lib/time/time-range";
import { formatInViewerZone } from "@/lib/time/viewer-zone";

interface Clash {
  startsAt: string | Date;
  own: {
    appointmentId: string;
    startsAt: string | Date;
    endsAt: string | Date;
  };
}

const LINK = "font-medium underline underline-offset-4";

/**
 * Beside the time on sale: the buyer is already busy then. It opens with the
 * sentence checkout refuses with. Over a class or webinar seat of theirs the
 * page may ask them to confirm; checkout refuses until they do.
 */
export function BuyerBusyNotice({
  clashes,
  zone,
  many = false,
  another = null,
  confirm = null,
}: Readonly<{
  clashes: readonly Clash[];
  zone: string;
  /** Several sessions are on sale together (a class), so each clash is named. */
  many?: boolean;
  /** Where another time or batch can be picked; absent when there is none. */
  another?: { label: string; href: string } | null;
  /** Given only when the overlap is a class or webinar seat, which they may book over. */
  confirm?: {
    checked: boolean;
    onChange: (checked: boolean) => void;
  } | null;
}>) {
  if (clashes.length === 0) return null;
  const day = (at: string | Date) =>
    formatInViewerZone(new Date(at), zone, "EEE d MMM");
  const mine = ({ own }: Clash) =>
    `${day(own.startsAt)}, ${timeRange(new Date(own.startsAt), new Date(own.endsAt), zone, { named: true })}`;
  const open = ({ own }: Clash) =>
    goHref("auto", `appointments/${encodeURIComponent(own.appointmentId)}`);
  return (
    <div
      role="status"
      className="space-y-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
    >
      {many ? (
        <>
          <p>
            You already have a session booked during {clashes.length} of these
            sessions:
          </p>
          <ul className="space-y-1">
            {clashes.map((clash) => (
              <li key={String(clash.startsAt)}>
                {day(clash.startsAt)}: yours is {mine(clash)}.{" "}
                <Link href={open(clash)} className={LINK}>
                  Open that booking
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p>
          {confirm
            ? "You have a seat in a class or webinar during this time"
            : "You already have a session booked during this time"}
          : {mine(clashes[0])}.{" "}
          <Link href={open(clashes[0])} className={LINK}>
            Open that booking
          </Link>
        </p>
      )}
      {confirm && (
        <SeatClashConfirm
          checked={confirm.checked}
          onChange={confirm.onChange}
        />
      )}
      {another && (
        <p>
          <Link href={another.href} className={LINK}>
            {another.label}
          </Link>
        </p>
      )}
    </div>
  );
}
