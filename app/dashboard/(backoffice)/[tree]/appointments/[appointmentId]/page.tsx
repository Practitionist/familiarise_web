import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { BookingPage } from "@/components/dashboard/backoffice/appointments/BookingPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { getStaffAppointment } from "@/lib/data/staff-appointments";
import { isId } from "@/schemas/common/id";

export const metadata: Metadata = { title: "Booking — Familiarise" };

/** One booking at its own URL; an id that names no booking is the tree's not-found. */
export default async function BackofficeBookingPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; appointmentId: string }> }>) {
  const { tree, appointmentId } = await params;
  await requireBackofficePage("appointments.manage", tree);
  if (!isId(appointmentId)) notFound();
  const booking = await getStaffAppointment(appointmentId);
  if (!booking) notFound();
  return <BookingPage booking={booking} />;
}
