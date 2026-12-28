import { rolesWithOrgPermission } from "@/lib/auth/org-permissions";
import prisma from "@/lib/prisma";

/**
 * Who hears, for an organisation that pays, that one of its bookings waits: its active members who may open the
 * "No time yet" list. `except` is the booking's own expert and learner, who hear on their own side.
 */
export async function payingOrgOperatorIds(
  organizationId: string,
  except: readonly string[],
): Promise<string[]> {
  const members = await prisma.orgMembership.findMany({
    where: {
      organizationId,
      organization: { status: "ACTIVE", deletedAt: null },
      status: "ACTIVE",
      role: { in: rolesWithOrgPermission("appointments.unscheduled.read") },
      userId: { notIn: [...except] },
    },
    select: { userId: true },
    orderBy: { userId: "asc" },
  });
  return members.map((member) => member.userId);
}
