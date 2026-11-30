import { NextResponse } from "next/server";

import { authorizeAppointment } from "@/lib/api/appointment-access";
import { answerFileRoute, fileApiError } from "@/lib/documents/api-error";
import { readBookingMaterials } from "@/lib/plans/booking-materials";

/** The booking's plan materials the viewer may open, whole-offering and per session; metadata only, opened through the viewer route. */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ appointmentId: string }> },
) {
  return answerFileRoute(async () => {
    const { appointmentId } = await params;
    // Only the booking's own people (and staff) reach its sessions; the plan rule then filters the files.
    const auth = await authorizeAppointment(appointmentId);
    if ("code" in auth) return fileApiError(auth.code);
    const materials = await readBookingMaterials(appointmentId, auth.userId);
    if (!materials) return fileApiError("NOT_FOUND");
    return NextResponse.json(materials, {
      headers: { "Cache-Control": "private, no-store" },
    });
  }, "plans");
}
