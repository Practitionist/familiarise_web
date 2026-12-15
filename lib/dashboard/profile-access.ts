import { cache } from "react";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import prisma from "@/lib/prisma";

const consultantProfileExists = cache(async (id: string) => {
  const row = await prisma.expertProfile.findUnique({
    where: { id },
    select: { id: true },
  });
  return row !== null;
});

const consulteeProfileExists = cache(async (id: string) => {
  const row = await prisma.learnerProfile.findUnique({
    where: { id },
    select: { id: true },
  });
  return row !== null;
});

type Viewer = {
  role: string;
  expertProfileId?: string | null;
  learnerProfileId?: string | null;
};

/** False for a missing profile, or for someone else's unless the viewer is an operator. Owners and strangers cost no query. */
export async function viewerMayOpenProfile(
  kind: "consultant" | "consultee",
  profileId: string,
  viewer: Viewer,
): Promise<boolean> {
  const owned =
    kind === "consultant" ? viewer.expertProfileId : viewer.learnerProfileId;
  if (owned === profileId) return true;
  if (!isBackofficeRole(viewer.role)) return false;
  return kind === "consultant"
    ? consultantProfileExists(profileId)
    : consulteeProfileExists(profileId);
}
