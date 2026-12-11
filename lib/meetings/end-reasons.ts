import { MeetingEndReason } from "@prisma/client";
import * as z from "zod";

export const meetingEndReasonSchema = z.nativeEnum(MeetingEndReason);

const STORED_END_REASON: ReadonlyMap<string, MeetingEndReason> = new Map(
  Object.values(MeetingEndReason).map((reason) => [
    reason.toLowerCase(),
    reason,
  ]),
);

/** A raw-SQL read returns the stored `@map` label (`call_ended`); this gives the enum value a Prisma read returns. */
export function endReasonFromStored(
  label: string | null,
): MeetingEndReason | null {
  if (label === null) return null;
  const reason = STORED_END_REASON.get(label);
  if (!reason) throw new Error(`Unknown stored Meeting.endedReason: ${label}`);
  return reason;
}

/** What an end means to money: a host's deliberate close, a platform outage, or nothing. */
export type EndReasonMoney = "host_end" | "outage" | "none";

export interface EndReasonPolicy {
  /** A person or ops closed the room on purpose; no later end event may overwrite it. */
  deliberate: boolean;
  /** Participants may come back to the same room; a join reopens or rebuilds it. */
  rejoinable: boolean;
  /** The host may reopen the room on a fresh call id inside the rejoin window. */
  hostReopenable: boolean;
  money: EndReasonMoney;
}

const policy = (
  deliberate: boolean,
  rejoinable: boolean,
  hostReopenable: boolean,
  money: EndReasonMoney,
): EndReasonPolicy => ({ deliberate, rejoinable, hostReopenable, money });

export const END_REASON_POLICY: Readonly<
  Record<MeetingEndReason, EndReasonPolicy>
> = {
  CALL_ENDED: policy(true, false, true, "host_end"),
  MAINTENANCE: policy(true, false, true, "outage"),
  ORG_DEACTIVATED: policy(true, false, false, "none"),
  ORG_DELETED: policy(true, false, false, "none"),
  SESSION_TIMEOUT: policy(false, true, false, "none"),
  ENDED_EARLY: policy(false, true, false, "none"),
  STREAM_ENDED: policy(false, false, true, "none"),
  RECONCILED: policy(false, false, false, "none"),
  RECONCILED_NO_END: policy(false, false, false, "none"),
  STREAM_NOT_FOUND: policy(false, false, false, "none"),
  STREAM_NOT_CONFIGURED: policy(false, false, false, "none"),
};

/** An ended row with no reason predates the vocabulary and is read as a host's deliberate close. */
const UNNAMED_END_POLICY = policy(true, false, true, "none");

/** The policy for a stored reason; a value outside the vocabulary reads as a Stream-sealed room. */
export function endReasonPolicy(
  reason: string | null | undefined,
): EndReasonPolicy {
  if (!reason) return UNNAMED_END_POLICY;
  const parsed = meetingEndReasonSchema.safeParse(reason);
  return parsed.success
    ? END_REASON_POLICY[parsed.data]
    : END_REASON_POLICY.STREAM_ENDED;
}

type EndedMeeting = {
  endedAt: Date | string | null;
  endedReason?: string | null;
} | null;

/** True when the room has ended and a participant join can neither continue nor rebuild it. */
export function endBlocksRejoin(meeting?: EndedMeeting): boolean {
  if (!meeting?.endedAt) return false;
  return !endReasonPolicy(meeting.endedReason).rejoinable;
}

/** True when the recorded end lets the host reopen the room on a fresh call id. */
export function endAllowsHostReopen(meeting?: EndedMeeting): boolean {
  if (!meeting?.endedAt) return false;
  return endReasonPolicy(meeting.endedReason).hostReopenable;
}

/** True when a recorded end must survive a later `incoming` end: a deliberate end always, a sealed end unless the newcomer is deliberate. */
export function recordedEndHolds(
  meeting: EndedMeeting | undefined,
  incoming: MeetingEndReason,
): boolean {
  if (!meeting?.endedAt) return false;
  const recorded = endReasonPolicy(meeting.endedReason);
  if (recorded.deliberate) return true;
  return !recorded.rejoinable && !END_REASON_POLICY[incoming].deliberate;
}

/** Stream's own words for a person ending the call; anything else Stream sends is `STREAM_ENDED`. */
const STREAM_PERSON_END_REASONS = new Set(["call_ended", "end_call"]);

/** Maps a `call.ended` webhook onto the vocabulary; Stream's raw reason is never persisted. */
export function mapStreamCallEndedReason(args: {
  endedBeforeStart: boolean;
  endedByUserId: string | null;
  streamReason?: string | null;
}): MeetingEndReason {
  if (args.endedBeforeStart) return MeetingEndReason.ENDED_EARLY;
  if (args.endedByUserId) return MeetingEndReason.CALL_ENDED;
  if (!args.streamReason || STREAM_PERSON_END_REASONS.has(args.streamReason)) {
    return MeetingEndReason.CALL_ENDED;
  }
  return MeetingEndReason.STREAM_ENDED;
}
