import type { CollaboratorRole } from "@prisma/client";
import { isPresenterRole, isSpeakingCrew } from "@/lib/collaborators/roles";
import type { MeetingRole } from "@/lib/meetings/access";
import {
  CALL_MEMBER_ROLE,
  CO_PRESENTER_CALL_ROLE,
  HOST_CALL_ROLE,
  VIEWER_CALL_ROLE,
} from "@/lib/stream/call-cid";

/** How a person was admitted to a room, as `resolveMeetingAccess` reports it. */
export interface RoomStanding {
  role: MeetingRole;
  coPresenter?: boolean;
  speakingCrew?: boolean;
}

/**
 * The one call role each person holds in a room: the expert `host`, an accepted presenter
 * `co_presenter`, a 1:1 learner and speaking crew `call_member`, and everyone else in a
 * webinar or class `viewer`, which cannot publish without a stage grant.
 */
export function callRoleFor(
  standing: RoomStanding,
  isOneToMany: boolean,
): string {
  if (standing.coPresenter) return CO_PRESENTER_CALL_ROLE;
  if (standing.role === "host") return HOST_CALL_ROLE;
  return isOneToMany && !standing.speakingCrew
    ? VIEWER_CALL_ROLE
    : CALL_MEMBER_ROLE;
}

/** The call role an accepted collaborator holds in the plan's webinar or class rooms. */
export function collaboratorCallRole(role: CollaboratorRole): string {
  const coPresenter = isPresenterRole(role);
  return callRoleFor(
    {
      role: coPresenter ? "host" : "participant",
      coPresenter,
      speakingCrew: isSpeakingCrew(role),
    },
    true,
  );
}
