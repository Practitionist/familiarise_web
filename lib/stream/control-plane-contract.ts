/**
 * The checked-in Stream control-plane contract: the intended state of the Stream
 * app that lives outside this repo. `scripts/stream/ensure*.ts` write it and
 * `lib/stream/control-plane-drift.ts` reads it, so the two cannot diverge.
 * Pure data and predicates only: no I/O, no SDK imports.
 */
import {
  CALL_MEMBER_ROLE,
  CO_PRESENTER_CALL_ROLE,
} from "@/lib/stream/call-cid";
import { compareStringsByCodeUnit } from "@/lib/stream/config-fingerprint";
import { DESIRED_EVENT_TYPES } from "@/lib/stream/webhook-events";

// ---------------------------------------------------------------------------
// App settings
// ---------------------------------------------------------------------------

export const TARGET_APP_SETTINGS = {
  guestUserCreationDisabled: true,
  /** Write-only on Stream: it can be applied but never read back. */
  enableHookPayloadCompression: false,
} as const;

// ---------------------------------------------------------------------------
// Chat unread reminders
// ---------------------------------------------------------------------------

/**
 * Stream emits `user.unread_message_reminder` only for a channel type with
 * `reminders` and `read_events` on; the interval equals the digest window.
 */
export const TARGET_CHAT_REMINDERS = {
  channelType: "messaging",
  remindersIntervalSeconds: 1800,
} as const;

export interface ChannelConfigLike {
  reminders?: boolean;
  read_events?: boolean;
}

/** Finding keys for the reminder settings; empty when they match the contract. */
export function chatReminderFindings(app: {
  reminders_interval?: number;
  channel_configs?: Record<string, ChannelConfigLike>;
}): string[] {
  const type = TARGET_CHAT_REMINDERS.channelType;
  const config = app.channel_configs?.[type];
  const findings: string[] = [];
  if (config?.reminders !== true)
    findings.push(`channel_type:${type}:reminders`);
  if (config?.read_events !== true) {
    findings.push(`channel_type:${type}:read_events`);
  }
  if (
    app.reminders_interval !== TARGET_CHAT_REMINDERS.remindersIntervalSeconds
  ) {
    findings.push("app:reminders_interval");
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Webhook hook
// ---------------------------------------------------------------------------

export const STREAM_WEBHOOK_PATH = "/api/stream/webhooks";

/** Every hook delivers to the production origin; `appUrl` is `NEXT_PUBLIC_APP_URL`. */
export function expectedWebhookUrl(appUrl: string): string {
  return `${appUrl.replace(/\/+$/, "")}${STREAM_WEBHOOK_PATH}`;
}

export const SORTED_DESIRED_EVENT_TYPES = Array.from(
  new Set(DESIRED_EVENT_TYPES),
).sort(compareStringsByCodeUnit);

export interface HookLike {
  id?: string;
  enabled?: boolean;
  hook_type?: string;
  product?: string;
  webhook_url?: string;
  event_types?: string[];
}

const CHAT_EVENT_PREFIXES = ["user.", "message.", "channel.", "member."];

export function productFor(eventType: string): "chat" | "video" {
  return CHAT_EVENT_PREFIXES.some((p) => eventType.startsWith(p))
    ? "chat"
    : "video";
}

/** One webhook hook per product, each carrying exactly that product's handled events. */
export function desiredEventTypesByProduct(): Record<
  "chat" | "video",
  typeof SORTED_DESIRED_EVENT_TYPES
> {
  return {
    chat: SORTED_DESIRED_EVENT_TYPES.filter((t) => productFor(t) === "chat"),
    video: SORTED_DESIRED_EVENT_TYPES.filter((t) => productFor(t) === "video"),
  };
}

export function hookProduct(hook: HookLike): string | undefined {
  return typeof hook.product === "string" ? hook.product : undefined;
}

export function hookAccepts(hook: HookLike, eventType: string): boolean {
  const product = hookProduct(hook);
  if (!product || product === "all") return true;
  return product === productFor(eventType);
}

export interface HookDriftReport {
  product: string;
  receivesAll: boolean;
  missing: string[];
  extra: string[];
  disabled: boolean;
  urlMismatch: boolean;
  hasDrift: boolean;
}

/** `expectedUrl` is omitted when the origin is unknown, which skips the URL comparison. */
export function evaluateHookDrift(
  hook: HookLike,
  eligible: readonly string[],
  expectedUrl?: string,
): HookDriftReport {
  const rawTypes = hook.event_types ?? [];
  const current = new Set(rawTypes);
  const receivesAll = rawTypes.length === 0 || current.has("*");
  const eligibleSet = new Set(eligible);
  const missing = receivesAll ? [] : eligible.filter((t) => !current.has(t));
  const extra = [...current].filter((t) => t !== "*" && !eligibleSet.has(t));
  const product = hookProduct(hook) ?? "unscoped";
  const disabled = hook.enabled === false;
  const urlMismatch =
    expectedUrl !== undefined && hook.webhook_url !== expectedUrl;
  const hasDrift =
    eligible.length > 0 &&
    (receivesAll ||
      missing.length > 0 ||
      extra.length > 0 ||
      disabled ||
      urlMismatch);
  return {
    product,
    receivesAll,
    missing,
    extra,
    disabled,
    urlMismatch,
    hasDrift,
  };
}

// ---------------------------------------------------------------------------
// Permission vocabulary
// ---------------------------------------------------------------------------

/** Matches a permission or its `-owner` / `-any-team` scoped variants against a base permission list. */
export function matchesPermissionWithScope(
  perm: string,
  basePermissions: readonly string[],
): boolean {
  return basePermissions.some(
    (base) =>
      perm === base || perm === `${base}-owner` || perm === `${base}-any-team`,
  );
}

export const BILLABLE_PERMISSIONS = [
  "start-recording",
  "stop-recording",
  "start-frame-recording",
  "stop-frame-recording",
  "start-raw-recording",
  "stop-raw-recording",
  "start-individual-recording",
  "stop-individual-recording",
  "start-transcription",
  "stop-transcription",
  "start-closed-captions",
  "stop-closed-captions",
  "start-broadcasting",
  "stop-broadcasting",
  "start-rtmp-broadcasts",
  "stop-rtmp-broadcast",
  "stop-all-rtmp-broadcasts",
  "use-noise-cancellation",
  "enable-noise-cancellation",
];

// ---------------------------------------------------------------------------
// Unused built-in call types
// ---------------------------------------------------------------------------

export const UNUSED_CALL_TYPES = [
  "livestream",
  "audio_room",
  "development",
  "audio_call",
  "agent",
] as const;

/** Stream's platform-staff roles; the app assigns none of them to an end user. */
export const STAFF_ROLES = [
  "admin",
  "global_admin",
  "global_moderator",
  "global_read_only",
  "moderator",
];

/** The grants an unused call type must hold: every role but staff holds none. */
export function hardenedUnusedTypeGrants(
  grants: Record<string, string[]>,
): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(grants).map(([role, held]) => [
      role,
      STAFF_ROLES.includes(role) ? held : [],
    ]),
  );
}

// ---------------------------------------------------------------------------
// The `default` call type
// ---------------------------------------------------------------------------

export const CREATE_CALL = "create-call";
export const JOIN_CALL = "join-call";
export const READ_CALL = "read-call";
export const END_CALL = "end-call";
export const LIST_RECORDINGS = "list-recordings";
export const LIST_TRANSCRIPTIONS = "list-transcriptions";

/**
 * Roles that hold no grant on `default`: the join route admits a person as
 * `call_member` or `co_presenter` before the client reads the call.
 */
export const NON_MEMBER_CALL_ROLES = ["user", "guest"];

export const DEFAULT_CALL_TYPE_REVOKED_PERMISSIONS = [
  ...BILLABLE_PERMISSIONS,
  CREATE_CALL,
  END_CALL,
  LIST_RECORDINGS,
];

/**
 * Call settings, permissions and membership change only through server routes that
 * act as admin, so no client role holds any of these in any scope.
 */
export const SERVER_ONLY_CALL_STRUCTURE = [
  "update-call",
  "update-call-settings",
  "update-call-permissions",
  "update-call-member",
  "update-call-member-role",
  "remove-call-member",
];

/**
 * A conduct removal ends the seat, records the reason and opens a support review,
 * so no client role kicks or blocks inside a call; the server does both as admin.
 */
const SERVER_ONLY_CALL_MODERATION = ["kick-user", "block-user"];

/**
 * A sealed room stays sealed at Stream: reopening rotates to a fresh call id, so no
 * member ever needs to join a call Stream has ended.
 */
export const JOIN_ENDED_CALL = "join-ended-call";

/** No admitted role holds these; transcripts reach clients only as signed links. */
const ADMITTED_ROLE_REVOKED_PERMISSIONS = [
  ...SERVER_ONLY_CALL_STRUCTURE,
  ...SERVER_ONLY_CALL_MODERATION,
  JOIN_ENDED_CALL,
  LIST_TRANSCRIPTIONS,
];

export function isRevokedClientPermission(perm: string): boolean {
  return matchesPermissionWithScope(
    perm,
    DEFAULT_CALL_TYPE_REVOKED_PERMISSIONS,
  );
}

/** The grants the `default` call type must hold, derived from what it holds now. */
export function intendedDefaultCallTypeGrants(
  existing: Record<string, string[]>,
): Record<string, string[]> {
  const grants: Record<string, string[]> = { ...existing };
  for (const role of NON_MEMBER_CALL_ROLES) {
    if (grants[role]) grants[role] = [];
  }

  const admitted = (held: string[] = []) =>
    held.filter(
      (g) => !matchesPermissionWithScope(g, ADMITTED_ROLE_REVOKED_PERMISSIONS),
    );
  if (grants[CO_PRESENTER_CALL_ROLE]) {
    grants[CO_PRESENTER_CALL_ROLE] = admitted(grants[CO_PRESENTER_CALL_ROLE]);
  }
  const memberGrants = admitted(grants[CALL_MEMBER_ROLE]).filter(
    (g) => !isRevokedClientPermission(g),
  );
  grants[CALL_MEMBER_ROLE] = memberGrants.includes(JOIN_CALL)
    ? memberGrants
    : [...memberGrants, JOIN_CALL];
  return grants;
}

// ---------------------------------------------------------------------------
// co_presenter role and session settings
// ---------------------------------------------------------------------------

export const TARGET_INACTIVITY_TIMEOUT_SECONDS = 300;

/** Publish plus mute, pin and backstage; never end-call, permission changes or billable starts. */
export const CO_PRESENTER_GRANTS = [
  "create-call-reaction",
  "join-backstage",
  "join-call",
  "list-recordings",
  "mute-users",
  "pin-call-track",
  "read-call",
  "screenshare",
  "send-audio",
  "send-closed-captions",
  "send-event",
  "send-video",
];

export function matchesCoPresenterGrants(
  grants: readonly string[] | undefined,
): boolean {
  const held = new Set(grants ?? []);
  return (
    held.size === CO_PRESENTER_GRANTS.length &&
    CO_PRESENTER_GRANTS.every((perm) => held.has(perm))
  );
}

// ---------------------------------------------------------------------------
// Chat channel types
// ---------------------------------------------------------------------------

/** The chat channel types the app creates; Postgres decides who is in them. */
export const CHAT_TYPES_IN_USE = ["messaging", "team"] as const;

export const CREATE_CHANNEL = "create-channel";

/**
 * Grants Stream scopes to the channel's owner (its `created_by`), so they would let a
 * creator read or act in a channel without being a member. A member's access comes
 * from `channel_member` and `channel_moderator`; membership and history change only
 * through server actions that authorise against Postgres. The `user` role keeps the
 * grants scoped to the person's own message, reaction, attachment or thread:
 * `delete-reaction-owner` is how any member removes their own reaction, whatever
 * owner resource Stream's permission record names.
 */
export const CHANNEL_CREATOR_REVOKED_GRANTS = [
  "add-links-owner",
  "ban-channel-member-owner",
  "create-attachment-owner",
  "create-mention-owner",
  "create-message-mark-owner",
  "create-message-owner",
  "create-reaction-owner",
  "create-reply-owner",
  "delete-channel-owner",
  "flag-message-owner",
  "mute-channel-owner",
  "pin-message-owner",
  "read-channel-members-owner",
  "read-channel-owner",
  "recreate-channel-owner",
  "remove-own-channel-membership-owner",
  "schedule-message-owner",
  "send-custom-event-owner",
  "truncate-channel-owner",
  "update-channel-cooldown-owner",
  "update-channel-frozen-owner",
  "update-channel-members-owner",
  "update-channel-owner",
  "upload-attachment-owner",
];

/** `user` always holds these, so a member can remove their own reaction; given back if a write dropped them. */
export const CHAT_USER_REQUIRED_GRANTS = ["delete-reaction-owner"];

/**
 * A channel moderator moderates messages; members, bans, slow mode, settings and
 * freezes stay with the server.
 */
export const CHANNEL_MODERATOR_REVOKED_GRANTS = [
  "ban-channel-member",
  "update-channel",
  "update-channel-cooldown",
  "update-channel-frozen",
  "update-channel-members",
];

/**
 * The grants a chat type in use must hold, derived from what it holds now: `user`
 * creates no channel and holds no channel-owner grant, `channel_moderator` loses the
 * structural grants in every scope, and every other role and grant is kept.
 */
export function intendedChatTypeGrants(
  existing: Record<string, string[]>,
): Record<string, string[]> {
  const grants: Record<string, string[]> = { ...existing };
  if (grants.user) {
    const kept = grants.user.filter(
      (perm) =>
        !matchesPermissionWithScope(perm, [CREATE_CHANNEL]) &&
        !CHANNEL_CREATOR_REVOKED_GRANTS.some(
          (g) => perm === g || perm === `${g}-any-team`,
        ),
    );
    const missing = CHAT_USER_REQUIRED_GRANTS.filter((g) => !kept.includes(g));
    grants.user =
      missing.length > 0
        ? [...kept, ...missing].sort(compareStringsByCodeUnit)
        : kept;
  }
  if (grants.channel_moderator) {
    grants.channel_moderator = grants.channel_moderator.filter(
      (perm) =>
        !matchesPermissionWithScope(perm, CHANNEL_MODERATOR_REVOKED_GRANTS),
    );
  }
  return grants;
}

/** Built-in chat types the app never creates or reads. */
export const UNUSED_CHAT_TYPES = [
  "agent",
  "commerce",
  "gaming",
  "livestream",
] as const;

export const CHAT_END_USER_ROLES = [
  "user",
  "guest",
  "anonymous",
  "channel_member",
  "channel_moderator",
];

/** The grants an unused chat type must hold: end-user roles hold none. */
export function hardenedUnusedChatTypeGrants(
  grants: Record<string, string[]>,
): Record<string, string[]> {
  const next: Record<string, string[]> = { ...grants };
  for (const role of CHAT_END_USER_ROLES) {
    if (next[role]) next[role] = [];
  }
  return next;
}

// ---------------------------------------------------------------------------
// Grant diffing
// ---------------------------------------------------------------------------

/** `role:permission` keys present in exactly one of the two grant maps. */
export function grantDifferences(
  actual: Record<string, string[]>,
  intended: Record<string, string[]>,
): string[] {
  const out: string[] = [];
  for (const role of new Set([
    ...Object.keys(actual),
    ...Object.keys(intended),
  ])) {
    const have = new Set(actual[role] ?? []);
    const want = new Set(intended[role] ?? []);
    for (const perm of have) if (!want.has(perm)) out.push(`${role}:${perm}`);
    for (const perm of want) if (!have.has(perm)) out.push(`${role}:-${perm}`);
  }
  return out.sort(compareStringsByCodeUnit);
}
