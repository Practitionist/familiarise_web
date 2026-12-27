import { personaHomeHref, type PersonaSource } from "@/lib/auth/personas";

export interface AfterCallViewer extends PersonaSource {
  role?: string | null;
  staffProfileId?: string | null;
}

/**
 * Where leaving a call lands: the org's appointments for an org call, else the
 * home of the viewer's side in this call (host: expert, participant: learner),
 * else the other persona's home when the viewer holds only that one.
 */
export function afterCallHref(
  viewer: AfterCallViewer | null | undefined,
  call: { isHost: boolean; organizationId: string | null },
): string {
  if (!viewer) return "/";
  if (call.organizationId) {
    return `/dashboard/organization/${call.organizationId}/appointments`;
  }
  const side = call.isHost ? "EXPERT" : "LEARNER";
  const sideHome =
    personaHomeHref(side, viewer) ??
    personaHomeHref(side === "EXPERT" ? "LEARNER" : "EXPERT", viewer);
  if (sideHome) return sideHome;
  if (viewer.role === "STAFF" && viewer.staffProfileId) {
    return "/dashboard/staff/support";
  }
  return "/";
}
