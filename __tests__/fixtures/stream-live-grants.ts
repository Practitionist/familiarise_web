/**
 * End-user grants on the live Stream app, with the staff roles trimmed: the chat types
 * read on 2026-12-16, the `default` call type on 2026-12-22. The control-plane tests
 * derive the intended state from these shapes.
 */

type Grants = Record<string, string[]>;

/** `user` on `messaging` and `team`. */
export const LIVE_CHAT_USER = [
  "add-links-owner",
  "cast-vote",
  "create-attachment-owner",
  "create-mention-owner",
  "create-message-mark-owner",
  "create-message-owner",
  "create-reaction-owner",
  "create-reply-owner",
  "delete-attachment-owner",
  "delete-message-owner",
  "delete-reaction-owner",
  "flag-message-owner",
  "mute-channel-owner",
  "pin-message-owner",
  "query-votes",
  "read-channel-members-owner",
  "read-channel-owner",
  "remove-own-channel-membership-owner",
  "run-message-action-owner",
  "schedule-message-owner",
  "send-custom-event-owner",
  "send-poll",
  "set-message-custom-data",
  "share-location-any-team",
  "update-message-owner",
  "update-own-channel-member-custom-data",
  "update-thread-owner",
  "upload-attachment-owner",
];

/** What `user` keeps: grants Stream scopes to the person's own message, attachment or thread, and the unscoped ones. */
export const INTENDED_CHAT_USER = [
  "cast-vote",
  "delete-attachment-owner",
  "delete-message-owner",
  "delete-reaction-owner",
  "query-votes",
  "run-message-action-owner",
  "send-poll",
  "set-message-custom-data",
  "share-location-any-team",
  "update-message-owner",
  "update-own-channel-member-custom-data",
  "update-thread-owner",
];

export const LIVE_CHANNEL_MEMBER = [
  "add-links",
  "create-message",
  "create-reaction",
  "flag-message",
  "mute-channel",
  "read-channel",
  "read-channel-members",
  "remove-own-channel-membership",
];

/** `channel_moderator`'s message moderation, which it keeps. */
export const CHANNEL_MODERATOR_KEPT = [
  "delete-message",
  "pin-message",
  "read-message-flags",
  "unblock-message",
];

export const liveChatType = (): Grants => ({
  user: [...LIVE_CHAT_USER],
  channel_member: [...LIVE_CHANNEL_MEMBER],
  channel_moderator: [
    ...CHANNEL_MODERATOR_KEPT,
    "ban-channel-member",
    "update-channel-cooldown",
    "update-message",
  ],
  admin: ["ban-channel-member", "create-channel", "update-channel-members"],
});

/** The `default` call type. */
export const liveDefaultCallType = (): Grants => ({
  user: [],
  guest: [],
  call_member: [
    "create-call-reaction",
    "join-call",
    "join-call-any-team",
    "mute-users-owner",
    "pin-call-track-owner",
    "read-call",
    "screenshare",
    "send-audio",
    "send-call-data",
    "send-closed-captions",
    "send-event",
    "send-video",
    "transcode",
  ],
  co_presenter: [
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
  ],
  admin: ["end-call", "read-call", "update-call-member-role"],
});

/** The unused `audio_call` type: end users hold member, settings and owner grants. */
export const liveAudioCallType = (): Grants => ({
  user: [
    "end-call",
    "kick-user-owner",
    "list-transcriptions",
    "read-call",
    "update-call-member",
    "update-call-settings-owner",
  ],
  call_member: ["read-call", "remove-call-member", "update-call-owner"],
  guest: ["read-call", "send-audio"],
  admin: ["update-call-member"],
  global_read_only: ["read-call"],
});
