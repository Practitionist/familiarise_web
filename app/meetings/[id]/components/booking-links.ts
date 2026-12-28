import { goHref } from "@/lib/dashboard/go";
import { caseKeyOf } from "@/lib/support/case-key";

export const APPOINTMENTS_HREF = goHref("auto", "appointments");
export const SUPPORT_HREF = goHref("auto", "support");

/** The booking a call belongs to, or the appointments list when the call names none. */
export function bookingBack(appointmentId: string | null | undefined) {
  return appointmentId
    ? {
        href: goHref("auto", `appointments/${appointmentId}`),
        label: "Back to the booking",
      }
    : { href: APPOINTMENTS_HREF, label: "Back to your appointments" };
}

/** This booking's support request in the person's own tree, as the room's report route picks it. */
export function bookingSupportHref(appointmentId: string, isHost: boolean) {
  return goHref(
    isHost ? "expert" : "client",
    `support/requests/${caseKeyOf({ kind: "booking", id: appointmentId })}`,
  );
}
