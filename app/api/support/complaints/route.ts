import { NextRequest, NextResponse } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readJsonBody } from "@/lib/api/parse";
import { supportError } from "@/lib/api/support-http";
import { recordStaffComplaint } from "@/lib/support/staff-complaint";
import { assertBodySize } from "@/lib/validation/limits";
import { StaffComplaintSchema } from "@/schemas/staff-complaint";

const ROUTE = "staff.support-complaints";

/** Staff record a grievance or privacy complaint taken by phone or email; it becomes the complainant's own case. */
export async function POST(req: NextRequest) {
  const auth = await requireBackofficeSurface("tickets.manage");
  if (auth.error) return auth.error;

  const tooLarge = assertBodySize(req);
  if (tooLarge) return tooLarge;
  const read = await readJsonBody(req);
  if (read.error) return read.error;
  const parsed = StaffComplaintSchema.safeParse(read.body);
  if (!parsed.success)
    return supportError({
      status: 400,
      code: "VALIDATION_FAILED",
      detail: parsed.error.flatten(),
      context: { route: ROUTE, action: "create" },
    });

  try {
    const recorded = await recordStaffComplaint(
      parsed.data,
      auth.session.user.id,
    );
    if (!recorded)
      return supportError({
        status: 404,
        code: "NOT_FOUND",
        message: "We couldn't find that account. Choose the complainant again.",
      });
    const { replayed, ...body } = recorded;
    return NextResponse.json(body, { status: replayed ? 200 : 201 });
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: ROUTE, action: "create" },
    });
  }
}
