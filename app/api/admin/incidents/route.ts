import { PlatformRole } from "@prisma/client";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { pageNumberSchema } from "@/lib/backoffice/list-paging";
import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { requiredConfirmShape } from "@/lib/backoffice/typed-confirm-door";
import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import {
  INCIDENTS_PAGE_SIZE,
  incidentStateSchema,
  readIncidentSuggestions,
  readIncidents,
} from "@/lib/backoffice/incidents-read";
import {
  declareIncident,
  incidentWindowSchema,
} from "@/lib/booking/platform-incidents";

/** Whether the viewer may act on an incident; a role the schema does not define may not. */
function mayDeclare(role: unknown): boolean {
  const parsed = z.nativeEnum(PlatformRole).safeParse(role);
  return (
    parsed.success && hasBackofficePermission(parsed.data, "incidents.declare")
  );
}

/**
 * The Incidents tab: declared incidents with remedy counts, and the read-only
 * suggestions. Which remedies gave up, and why, goes only to a viewer who may
 * act on an incident; anyone else is given the counts.
 */
export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("incidents.read");
  if (auth.error) return auth.error;
  const page = pageNumberSchema.parse(
    req.nextUrl.searchParams.get("page") ?? undefined,
  );
  // An unknown state lists every incident.
  const state = incidentStateSchema
    .nullable()
    .catch(null)
    .parse(req.nextUrl.searchParams.get("state"));
  const { rows, total } = await readIncidents(page, state, {
    failedRemedyDetail: mayDeclare(auth.session.user.role),
  });
  const suggestions = await readIncidentSuggestions();
  return NextResponse.json(
    {
      incidents: rows,
      total,
      page,
      pageSize: INCIDENTS_PAGE_SIZE,
      suggestions,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

const isoDateTime = z.string().datetime({ offset: true });

/** Declares one incident window; the same window again returns the first incident. The settle job then voids and refunds it unasked, so REFUND is typed here. */
export const POST = withOpsAction(
  "incidents.declare",
  "incident.declare",
  {
    startsAt: isoDateTime,
    endsAt: isoDateTime,
    ...requiredConfirmShape(TYPED_CONFIRM_WORDS.refund),
  },
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const parsed = incidentWindowSchema(new Date()).safeParse(body);
      if (!parsed.success) {
        throw new OpsRefusal(
          "INVALID_WINDOW",
          parsed.error.issues[0]?.message ?? "Invalid incident window.",
          400,
        );
      }
      const incident = await declareIncident(tx, {
        ...parsed.data,
        reason: body.reason,
        declaredByUserId: actor.userId,
      });
      return {
        target: { kind: "PlatformIncident", id: incident.id },
        correlationId: `incident:${incident.id}`,
        after: {
          startsAt: parsed.data.startsAt.toISOString(),
          endsAt: parsed.data.endsAt.toISOString(),
          created: incident.created,
        },
        response: { incidentId: incident.id, created: incident.created },
        status: incident.created ? 201 : 200,
      };
    },
  },
  { stepUp: true },
);
