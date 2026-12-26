import prisma from "@/lib/prisma";

/**
 * The experts who can give an offering. The form requires one and the server
 * checks the membership again, so this list is a convenience, not permission.
 */
export async function readOrgExperts(orgId: string) {
  const rows = await prisma.orgMembership.findMany({
    where: {
      organizationId: orgId,
      status: "ACTIVE",
      persona: "EXPERT",
      expertProfileId: { not: null },
    },
    select: {
      expertProfileId: true,
      expertProfile: { select: { verificationStatus: true } },
      user: { select: { name: true, email: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  return rows.flatMap((m) =>
    m.expertProfileId
      ? [
          {
            id: m.expertProfileId,
            name: m.user.name ?? m.user.email,
            checked: m.expertProfile?.verificationStatus === "VERIFIED",
          },
        ]
      : [],
  );
}
export type OrgExpert = Awaited<ReturnType<typeof readOrgExperts>>[number];
