/**
 * #1134 P1-5 — one definition of the Stream call cid, because there were four.
 *
 * A Stream call is addressed as `<type>:<id>`. Three sites in recording-service
 * split on `:` defensively, the session and recording webhook handlers each did
 * their own `call_cid.split(":")[1] || call_cid`, and the orphan reconciler
 * passed the stored value straight through — so a prefixed value 404'd there and
 * was silently recorded as an UNVERIFIED completion. All of them go through here
 * now.
 *
 * `Meeting.streamCallId` stores the BARE id (e.g. `occurrence-<occurrenceId>`),
 * never the cid. Stream webhooks send the cid. Keep the two straight.
 */

/**
 * The call type every appointment call uses.
 *
 * Deliberately still Stream's built-in `default` rather than a bespoke type: a
 * call's type is immutable once created, so a new type would only protect calls
 * made after the cutover and leave every existing one permissive forever.
 * Hardening `default`'s grants in place covers both (#1134 P0-1). Adding other
 * types later — a livestream, say — is unaffected by this choice.
 */
export const STREAM_CALL_TYPE = "default";

/** The call role of a 1:1 learner and of speaking crew: join, watch and publish. */
export const CALL_MEMBER_ROLE = "call_member";

/** One composite file per call, the shape every reader of `Recording` expects. */
export const RECORDING_TYPE = "composite";

/** Custom call role on `default` that adds mute, pin and backstage to the publish grants; never end or permission changes. */
export const CO_PRESENTER_CALL_ROLE = "co_presenter";

/** Stream's built-in `host` role; on `default` it holds what `co_presenter` holds. */
export const HOST_CALL_ROLE = "host";

/** Custom view-only call role on `default`, held by webinar and class attendees: join, watch and react; publishing needs a stage grant. */
export const VIEWER_CALL_ROLE = "viewer";

/** Bare call id → cid. Idempotent: an already-prefixed value is returned as-is. */
export function toCallCid(
  callId: string,
  type: string = STREAM_CALL_TYPE,
): string {
  return callId.includes(":") ? callId : `${type}:${callId}`;
}

/**
 * cid → bare call id. Accepts a bare id unchanged, so it is safe to apply to a
 * value of unknown provenance.
 */
export function toCallId(callCidOrId: string): string {
  const separator = callCidOrId.indexOf(":");
  return separator === -1
    ? callCidOrId
    : callCidOrId.slice(separator + 1) || callCidOrId;
}

const OCCURRENCE_CALL_ID_PATTERN = /^occurrence-(.+?)(?:-r[a-z0-9]+)?$/i;

/**
 * Extracts the underlying `AppointmentOccurrence.id` from a canonical or
 * reopened Stream call identifier (`occurrence-<id>` or `occurrence-<id>-r<base36>`).
 */
export function parseOccurrenceIdFromCallId(
  callCidOrId: string,
): string | null {
  const bare = toCallId(callCidOrId);
  const match = OCCURRENCE_CALL_ID_PATTERN.exec(bare);
  return match ? match[1] : null;
}

/** cid → call type, falling back to the app default for a bare id. */
export function callTypeFromCid(callCidOrId: string): string {
  const separator = callCidOrId.indexOf(":");
  return separator === -1
    ? STREAM_CALL_TYPE
    : callCidOrId.slice(0, separator) || STREAM_CALL_TYPE;
}

/** Extract anchor occurrence/slot ID from `slot-<id>[-r<suffix>]` or `occurrence-<id>[-r<suffix>]`. */
export function parseSlotIdFromCallId(callCidOrId: string): string | null {
  const bare = toCallId(callCidOrId);
  const match = bare.match(/^(?:slot|occurrence)-(.+?)(?:-r[a-z0-9]+)?$/i);
  return match?.[1] ?? null;
}

/** The call id a session's room is first created under; a rebuilt room appends `-r<base36>`. */
export function canonicalCallId(occurrenceId: string): string {
  return `occurrence-${occurrenceId}`;
}
