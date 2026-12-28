import "server-only";

import prisma from "@/lib/prisma";

/** The user who owns an expert profile; null when there is no such profile. */
export async function readExpertOwnerUserId(
  expertProfileId: string,
): Promise<string | null> {
  const profile = await prisma.expertProfile.findUnique({
    where: { id: expertProfileId },
    select: { userId: true },
  });
  return profile?.userId ?? null;
}
