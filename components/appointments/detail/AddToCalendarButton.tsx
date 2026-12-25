import { CalendarPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { buildIcs } from "@/lib/appointments/ics";
import {
  isDeadOccurrence,
  isOccurrenceOver,
} from "@/lib/appointments/occurrences";
import { seatLapsedOrReleased } from "@/lib/appointments/status";
import type { AppointmentVM } from "@/lib/appointments/view-model";

/** An .ics of the booking's upcoming sessions, built in the browser. */
function downloadIcs(
  vm: AppointmentVM,
  sessions: AppointmentVM["occurrences"],
) {
  const ics = buildIcs({
    title: vm.title,
    description: vm.counterpart.audience
      ? vm.title
      : `With ${vm.counterpart.name}`,
    url: window.location.href,
    sessions: sessions.map((o) => ({
      id: o.occurrenceId,
      startsAt: o.startsAt,
      endsAt: o.endsAt,
    })),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const url = URL.createObjectURL(
    new Blob([ics], { type: "text/calendar;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = `${vm.title.replaceAll(/[^\w-]+/g, "-").slice(0, 60) || "session"}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** Offered while a booked session is still ahead and the viewer's seat stands. */
export function AddToCalendarButton({ vm }: Readonly<{ vm: AppointmentVM }>) {
  const sessions = vm.occurrences.filter(
    (o) => !o.isTentative && !isDeadOccurrence(o) && !isOccurrenceOver(o),
  );
  if (sessions.length === 0 || seatLapsedOrReleased(vm)) return null;
  return (
    <Button
      variant="outline"
      size="sm"
      className="h-10 sm:h-9"
      onClick={() => downloadIcs(vm, sessions)}
    >
      <CalendarPlus className="mr-1.5 h-4 w-4" />
      Add to calendar
    </Button>
  );
}
