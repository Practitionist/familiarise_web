/**
 * GET /api/organizations/[orgId]/appointments
 *
 * Org-scoped appointments list (#674 / B1-hybrid). MANAGER+ at the org.
 * Forces `scope = org:<orgId>`; calls the same shared service that the
 * personal `/api/appointments?orgScope=...` route uses, so the response
 * shape is identical.
 *
 * Query params: `appointmentType`, `page`, `perPage`, `q` (title or person),
 * `status`, and `members=suspended` (sessions of suspended members, which
 * Overview links to).
 */

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { getOrgAppointments } from "@/lib/data/org-appointments";
import { parsePagination } from "@/lib/enterprise/validators";
import { OrgAppointmentStatusSchema } from "@/lib/appointments/org-list-filters";

// TRIAL is absent on purpose. A trial is a B2C acquisition session — checkout
// never stamps Appointment.organizationId on one — so the org scope's where
// clause can only ever return zero trial rows. Accepting the value offered a
// filter that silently answered "none of this org's trials" when the truth is
// that an org does not have any. See lib/api/scope/list-appointments.ts.
const QuerySchema = z.object({
  appointmentType: z
    .enum(["CONSULTATION", "MENTORSHIP", "WEBINAR", "CLASS"])
    .optional(),
  members: z.literal("suspended").optional(),
  q: z.string().trim().max(100).optional(),
  status: OrgAppointmentStatusSchema.optional(),
});

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ orgId: string }> },
) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: "operations.read",
  });
  if (access.error) return access.error;

  const url = new URL(req.url);
  const filters = QuerySchema.safeParse({
    appointmentType: url.searchParams.get("appointmentType") ?? undefined,
    members: url.searchParams.get("members") ?? undefined,
    q: url.searchParams.get("q") ?? undefined,
    status: url.searchParams.get("status") ?? undefined,
  });
  if (!filters.success) {
    return NextResponse.json(
      { error: "Invalid query", detail: filters.error.flatten() },
      { status: 400 },
    );
  }
  const pagination = parsePagination(url);

  const result = await getOrgAppointments(orgId, {
    appointmentType: filters.data.appointmentType,
    suspendedMembersOnly: filters.data.members === "suspended",
    q: filters.data.q,
    status: filters.data.status,
    page: pagination.page,
    perPage: pagination.pageSize,
  });
  return NextResponse.json(result);
}
