/**
 * Who, of the organisation that hosts a webinar or class, reads the list of people who joined it.
 * The host is the organisation on the event's plan; one that only pays for seats never reads it.
 */
import type { GroupEventKind } from "@/lib/events/roster-kind";
import type { OrgSurface } from "@/lib/auth/org-permissions";
import type { PrismaLike } from "@/lib/prisma";
import { isId } from "@/schemas/common/id";

export const ROSTER_READ_GRANTS = [
  "catalog.manage",
  "operations.read",
] as const satisfies readonly OrgSurface[];

export const ROSTER_REMOVE_GRANTS = [
  "catalog.manage",
  "appointments.actForOrg.cancel",
] as const satisfies readonly OrgSurface[];

/** The people data key: its holders may already export people's personal data, so they read whole email addresses. */
export const ROSTER_EMAIL_GRANT = "dataExports.people" satisfies OrgSurface;

/** Whether this organisation owns the plan behind the webinar or class. */
export async function hostsGroupEvent(
  db: PrismaLike,
  organizationId: string,
  kind: GroupEventKind,
  eventId: string,
): Promise<boolean> {
  if (!isId(eventId)) return false;
  const found =
    kind === "webinar"
      ? await db.webinar.count({
          where: { id: eventId, webinarPlan: { organizationId } },
        })
      : await db.class.count({
          where: { id: eventId, classPlan: { organizationId } },
        });
  return found > 0;
}
