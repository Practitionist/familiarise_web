/**
 * Shared Stream channel ID conventions and utilities.
 * All channel ID pattern detection should go through these helpers
 * to avoid scattered .startsWith()/.includes() checks.
 */

// Channel ID prefixes
export const DM_PREFIX = "dm-";
/**
 * Org-scoped and overflow DM forms, both minted by `getDmChannelId`.
 *
 * These are NOT covered by `DM_PREFIX`: `"dmo-".startsWith("dm-")` is false, so
 * before they were declared here `getChannelTypeFromId` resolved every
 * org-context DM as `team` — a channel created as `messaging` — and
 * `MANAGED_CHANNEL_PREFIXES` skipped them entirely. Any new DM shape must be added here as well as in
 * `lib/stream-utils.ts`, or it silently falls into the `team` arm below.
 */
export const DM_ORG_PREFIX = "dmo-";
export const DM_HASHED_PREFIX = "dmh-";
export const WEBINAR_PREFIX = "webinar-";
export const CLASS_PREFIX = "class-";
export const COLLAB_PREFIX = "collab-";
/**
 * Legacy per-booking ids: nothing creates them, they are not managed, and
 * `getChannelTypeFromId` still resolves the channels that survive.
 */
export const CONSULTATION_PREFIX = "consultation-";
export const SUBSCRIPTION_PREFIX = "subscription-";

/**
 * Legacy underscore event ids (`webinar_…` / `class_…`). Not managed: no
 * `ChatChannel` row names them, so the chat reconciler never touches them;
 * `scripts/stream/sweep-legacy-underscore-channels.ts` sweeps them, dry-run by default.
 */
export const LEGACY_WEBINAR_PREFIX = "webinar_";
export const LEGACY_CLASS_PREFIX = "class_";
export const LEGACY_EVENT_PREFIXES = [
  LEGACY_WEBINAR_PREFIX,
  LEGACY_CLASS_PREFIX,
] as const;

/** True for the legacy underscore event ids described above. */
export function isLegacyEventChannel(channelId: string | undefined): boolean {
  if (!channelId) return false;
  return LEGACY_EVENT_PREFIXES.some((prefix) => channelId.startsWith(prefix));
}

/**
 * Prefixes whose membership Postgres derives: the chat reconciler
 * (`lib/stream/chat-channel/`) owns their members and manual adds are refused.
 */
export const MANAGED_CHANNEL_PREFIXES = [
  WEBINAR_PREFIX,
  CLASS_PREFIX,
  COLLAB_PREFIX,
  DM_PREFIX,
  DM_ORG_PREFIX,
  DM_HASHED_PREFIX,
] as const;

/** True for a channel whose membership Postgres derives; only eligibility may add to or keep it. */
export function isManagedChannel(channelId: string | undefined): boolean {
  if (!channelId) return false;
  return MANAGED_CHANNEL_PREFIXES.some((prefix) =>
    channelId.startsWith(prefix),
  );
}

/** Build the collaborator channel ID for a webinar or class plan */
export function collabChannelId(
  planType: "webinar" | "class",
  planId: string,
): string {
  return `${COLLAB_PREFIX}${planType}-${planId}`;
}

/** Check if channel is a webinar or class event channel (group/team) */
export function isEventChannel(channelId: string | undefined): boolean {
  if (!channelId) return false;
  return (
    channelId.startsWith(WEBINAR_PREFIX) || channelId.startsWith(CLASS_PREFIX)
  );
}

/** Splits a `webinar-`/`class-` channel id into its event type and plan id; null for any other id. */
export function parseEventChannelId(
  channelId: string | undefined,
): { eventType: "webinar" | "class"; eventId: string } | null {
  if (!channelId) return null;
  for (const [prefix, eventType] of [
    [WEBINAR_PREFIX, "webinar"],
    [CLASS_PREFIX, "class"],
  ] as const) {
    if (channelId.startsWith(prefix) && channelId.length > prefix.length) {
      return { eventType, eventId: channelId.slice(prefix.length) };
    }
  }
  return null;
}

/** Check if channel is a direct message, in any of its three id forms */
export function isDMChannel(channelId: string | undefined): boolean {
  if (!channelId) return false;
  return (
    channelId.startsWith(DM_PREFIX) ||
    channelId.startsWith(DM_ORG_PREFIX) ||
    channelId.startsWith(DM_HASHED_PREFIX)
  );
}

/** Check if channel is a collaborator channel */
export function isCollaboratorChannel(channelId: string | undefined): boolean {
  if (!channelId) return false;
  return channelId.startsWith(COLLAB_PREFIX);
}

/**
 * Infer Stream channel type from channel ID prefix.
 * DM (all three forms), collaborator, consultation, and subscription channels
 * use "messaging". Event channels (webinar, class) use "team".
 *
 * The `team` return is a FALLBACK, not a match — an unrecognised prefix lands
 * there. That is why `dmo-` resolved as `team` for as long as it went
 * undeclared: nothing errors, the wrong type is simply handed to
 * `client.channel(type, id)`, which then addresses a channel that does not
 * exist and 404s or creates a second one.
 */
export function getChannelTypeFromId(channelId: string): "messaging" | "team" {
  if (
    isDMChannel(channelId) ||
    channelId.startsWith(COLLAB_PREFIX) ||
    channelId.startsWith(CONSULTATION_PREFIX) ||
    channelId.startsWith(SUBSCRIPTION_PREFIX)
  ) {
    return "messaging";
  }
  // Everything else is `team`, INCLUDING the legacy underscore event ids —
  // which is the right answer for them, reached by the fallback rather than by
  // a match. That is worth knowing rather than relying on: the same fallback
  // returning a plausible answer is how `dmo-` addressed the wrong channel type
  // for months. `isLegacyEventChannel` is what to reach for when the
  // distinction matters.
  return "team";
}
