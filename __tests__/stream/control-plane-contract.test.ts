/**
 * @vitest-environment node
 */

/**
 * The intended Stream grants, pinned against the shape of the live app's grant maps:
 * a signed-in user, a channel or call creator and a channel moderator hold no
 * structural power; the server does it as admin.
 */

import { describe, expect, it } from "vitest";
import {
  CALL_ROLE_GRANTS,
  CHAT_TYPES_IN_USE,
  chatMessageWindowFindings,
  UNUSED_CALL_TYPES,
  UNUSED_CHAT_TYPES,
  additiveDefaultCallTypeGrants,
  grantDifferences,
  hardenedUnusedChatTypeGrants,
  hardenedUnusedTypeGrants,
  intendedChatTypeGrants,
  intendedDefaultCallTypeGrants,
  matchesPermissionWithScope,
  splitPlannedGrantRemovals,
} from "../../lib/stream/control-plane-contract";
import { isPresenterRole, isSpeakingCrew } from "../../lib/collaborators/roles";
import { getChannelTypeFromId } from "../../lib/stream-channel-ids";
import {
  CHANNEL_MODERATOR_KEPT,
  INTENDED_CHAT_USER,
  LIVE_CHANNEL_MEMBER,
  liveAudioCallType,
  liveChatType,
  liveDefaultCallType,
} from "../fixtures/stream-live-grants";

type Grants = Record<string, string[]>;

/** The `team` grants before the first apply: `user` also held create-channel and the structural creator grants. */
const LIVE_TEAM = (): Grants => ({
  ...liveChatType(),
  user: [
    ...liveChatType().user,
    "create-channel",
    "delete-channel-owner",
    "recreate-channel-owner",
    "truncate-channel-owner",
    "update-channel-members-owner",
    "update-channel-owner",
  ],
  channel_moderator: [
    ...liveChatType().channel_moderator,
    "update-channel",
    "update-channel-frozen",
    "update-channel-members",
  ],
});

/** A grant on any of these lets its holder read or post in a channel. */
const CHANNEL_ACCESS =
  /^(read-channel|read-channel-members|create-message|create-reply|create-reaction|create-attachment|upload-attachment|send-custom-event)(-owner)?(-any-team)?$/;

describe("chat types in use", () => {
  it("are messaging and team", () => {
    expect([...CHAT_TYPES_IN_USE]).toEqual(["messaging", "team"]);
  });

  it.each([
    ["live today", liveChatType],
    ["before the first apply", LIVE_TEAM],
  ])(
    "%s: user keeps only its own-message, reaction, attachment and thread grants",
    (_when, live) => {
      expect(intendedChatTypeGrants(live()).user).toEqual(INTENDED_CHAT_USER);
    },
  );

  it("gives user back the grant a member removes their own reaction with", () => {
    const intended = intendedChatTypeGrants({
      user: ["update-message-owner"],
      channel_member: ["create-reaction"],
    });
    expect(intended.user).toEqual([
      "delete-reaction-owner",
      "update-message-owner",
    ]);
    expect(
      grantDifferences({ user: ["update-message-owner"] }, intended),
    ).toContain("user:-delete-reaction-owner");
  });

  it("strips a scoped create-channel and a team-scoped channel-owner grant too", () => {
    const intended = intendedChatTypeGrants({
      user: [
        "create-channel-any-team",
        "read-channel-owner-any-team",
        "update-message-owner",
      ],
    });
    expect(intended.user).toEqual([
      "delete-reaction-owner",
      "update-message-owner",
    ]);
  });

  it("channel_moderator keeps message moderation and loses ban, slow mode and the structural grants in every scope", () => {
    const intended = intendedChatTypeGrants({
      ...LIVE_TEAM(),
      channel_moderator: [
        ...LIVE_TEAM().channel_moderator,
        "ban-channel-member-owner",
        "update-channel-cooldown-any-team",
      ],
    });
    expect(intended.channel_moderator).toEqual(CHANNEL_MODERATOR_KEPT);
  });

  it("channel_moderator deletes any message and edits only its own, through user", () => {
    const intended = intendedChatTypeGrants(liveChatType());
    expect(intended.channel_moderator).toContain("delete-message");
    expect(intended.channel_moderator).not.toContain("update-message");
    expect(intended.user).toContain("update-message-owner");
  });

  it("keeps every other role as it is", () => {
    const live = LIVE_TEAM();
    const intended = intendedChatTypeGrants(live);
    expect(intended.channel_member).toEqual(LIVE_CHANNEL_MEMBER);
    expect(intended.admin).toEqual(live.admin);
  });

  it("gives an organisation-scoped channel the same grants: grants are per type and org ids live in channel data", () => {
    // `dmo-` DMs and organisation event chats are ordinary `messaging` and `team` channels.
    for (const id of ["dmo-org1-a-b", "dm-a-b", "webinar-e1", "class-e2"]) {
      expect(CHAT_TYPES_IN_USE as readonly string[]).toContain(
        getChannelTypeFromId(id),
      );
    }
    // The grants are a function of the type's live grants alone: no channel id, org or role input.
    expect(intendedChatTypeGrants).toHaveLength(1);
  });

  // Once removed, a person holds only the app-wide `user` role on the channel they created.
  it.each([
    ["a removed collaborator who created a session chat", "team"],
    ["a DM party removed from a DM they created", "messaging"],
    [
      "an organisation host removed from the organisation, on the event channel they created",
      "team",
    ],
  ])("%s holds nothing that reads or posts in it", (_who, type) => {
    expect(CHAT_TYPES_IN_USE as readonly string[]).toContain(type);
    const user = intendedChatTypeGrants(liveChatType()).user;
    expect(user.filter((p) => CHANNEL_ACCESS.test(p))).toEqual([]);
  });

  it("a member's read, post, react, flag, mute and leave come from channel_member", () => {
    const member = intendedChatTypeGrants(liveChatType()).channel_member;
    for (const perm of [
      "read-channel",
      "create-message",
      "create-reaction",
      "flag-message",
      "mute-channel",
      "remove-own-channel-membership",
    ]) {
      expect(member).toContain(perm);
    }
  });

  it("an accepted moderator collaborator keeps message moderation and cannot ban, set slow mode, change members or freeze", () => {
    const moderator = intendedChatTypeGrants(LIVE_TEAM()).channel_moderator;
    expect(moderator).toEqual(expect.arrayContaining(CHANNEL_MODERATOR_KEPT));
    for (const perm of [
      "ban-channel-member",
      "update-channel-cooldown",
      "update-channel-members",
      "update-channel",
      "update-channel-frozen",
    ]) {
      expect(moderator).not.toContain(perm);
    }
  });
});

describe("unused chat types", () => {
  it("never include a type in use", () => {
    for (const type of UNUSED_CHAT_TYPES) {
      expect(CHAT_TYPES_IN_USE as readonly string[]).not.toContain(type);
    }
    expect([...UNUSED_CHAT_TYPES]).toEqual([
      "agent",
      "commerce",
      "gaming",
      "livestream",
    ]);
  });

  it("grant end users nothing and leave staff roles alone", () => {
    const hardened = hardenedUnusedChatTypeGrants(LIVE_TEAM());
    for (const role of ["user", "channel_member", "channel_moderator"]) {
      expect(hardened[role]).toEqual([]);
    }
    expect(hardened.admin).toEqual(LIVE_TEAM().admin);
    expect(hardened).not.toHaveProperty("guest");
  });
});

describe("unused call types", () => {
  it("include audio_call and agent, never default", () => {
    expect(UNUSED_CALL_TYPES).toEqual(
      expect.arrayContaining(["audio_call", "agent"]),
    );
    expect(UNUSED_CALL_TYPES as readonly string[]).not.toContain("default");
  });

  it("hold no end-user grant at all and leave staff roles alone", () => {
    const live = liveAudioCallType();
    const hardened = hardenedUnusedTypeGrants({ ...live, host: ["end-call"] });
    for (const role of ["user", "call_member", "guest", "host"]) {
      expect(hardened[role]).toEqual([]);
    }
    expect(hardened.admin).toEqual(live.admin);
    expect(hardened.global_read_only).toEqual(live.global_read_only);
  });
});

describe("the default call type", () => {
  /** Structure, moderation, recordings, transcripts and everything billable happen in server routes only. */
  const SERVER_ONLY = [
    "block-user",
    "create-call",
    "delete-call",
    "delete-recording",
    "delete-transcription",
    "enable-noise-cancellation",
    "end-call",
    "join-ended-call",
    "kick-user",
    "list-recordings",
    "list-transcriptions",
    "remove-call-member",
    "start-broadcasting",
    "start-closed-captions",
    "start-frame-recording",
    "start-individual-recording",
    "start-raw-recording",
    "start-recording",
    "start-rtmp-broadcasts",
    "start-transcription",
    "stop-all-rtmp-broadcasts",
    "stop-broadcasting",
    "stop-closed-captions",
    "stop-frame-recording",
    "stop-individual-recording",
    "stop-raw-recording",
    "stop-recording",
    "stop-rtmp-broadcast",
    "stop-transcription",
    "transcode",
    "update-call",
    "update-call-member",
    "update-call-member-role",
    "update-call-permissions",
    "update-call-settings",
    "use-noise-cancellation",
  ];
  const WATCH = ["create-call-reaction", "join-call", "read-call"];
  const PUBLISH = ["screenshare", "send-audio", "send-event", "send-video"];
  const LEAD = ["join-backstage", "mute-users", "pin-call-track"];

  it.each([
    ["host", [...WATCH, ...PUBLISH, ...LEAD]],
    ["co_presenter", [...WATCH, ...PUBLISH, ...LEAD]],
    ["call_member", [...WATCH, ...PUBLISH]],
    ["viewer", WATCH],
  ])("%s holds exactly its allow-list", (role, expected) => {
    const intended = intendedDefaultCallTypeGrants(liveDefaultCallType());
    expect([...intended[role]].sort()).toEqual([...expected].sort());
  });

  it("no allow-list holds a server-only grant or a creator- or team-scoped one", () => {
    expect(Object.keys(CALL_ROLE_GRANTS)).toHaveLength(4);
    for (const held of Object.values(CALL_ROLE_GRANTS)) {
      expect(
        held.filter((p) => matchesPermissionWithScope(p, SERVER_ONLY)),
      ).toEqual([]);
      expect(held.filter((p) => /-(owner|any-team)$/.test(p))).toEqual([]);
    }
  });

  it("intends the same grants from an empty app as from the live app", () => {
    const { admin, ...fromLive } = intendedDefaultCallTypeGrants(
      liveDefaultCallType(),
    );
    expect(admin).toEqual(liveDefaultCallType().admin);
    expect(intendedDefaultCallTypeGrants({})).toEqual(fromLive);
  });

  it("a non-member and a role the contract does not name hold nothing", () => {
    const intended = intendedDefaultCallTypeGrants({
      ...liveDefaultCallType(),
      user: ["read-call"],
      guest: ["read-call"],
      speaker: ["send-audio"],
    });
    for (const role of ["user", "guest", "speaker"]) {
      expect(intended[role]).toEqual([]);
    }
  });

  it("an accepted presenter collaborator leads the room as the host does; a speaking crew member only publishes", () => {
    const { host, co_presenter, call_member } = CALL_ROLE_GRANTS;
    expect(isPresenterRole("CO_HOST")).toBe(true);
    expect(co_presenter).toEqual(host);
    expect(isSpeakingCrew("GUEST_SPEAKER")).toBe(true);
    expect(call_member).toEqual(expect.arrayContaining(PUBLISH));
    expect(call_member.filter((p) => LEAD.includes(p))).toEqual([]);
  });

  it("the additive grants only add, and only for host and viewer on the live app", () => {
    const live = liveDefaultCallType();
    const added = grantDifferences(live, additiveDefaultCallTypeGrants(live));
    expect(added).toEqual(
      ["host", "viewer"].flatMap((role) =>
        [...CALL_ROLE_GRANTS[role]].sort().map((perm) => `${role}:-${perm}`),
      ),
    );
  });

  it("everything the full write takes off the live app is a planned removal", () => {
    const live = additiveDefaultCallTypeGrants(liveDefaultCallType());
    const { planned, unplanned } = splitPlannedGrantRemovals(
      grantDifferences(live, intendedDefaultCallTypeGrants(live)),
    );
    expect(unplanned).toEqual([]);
    expect(planned).toEqual([
      "call_member:join-call-any-team",
      "call_member:mute-users-owner",
      "call_member:pin-call-track-owner",
      "call_member:send-call-data",
      "call_member:send-closed-captions",
      "call_member:transcode",
      "co_presenter:list-recordings",
      "co_presenter:send-closed-captions",
    ]);
  });
});

describe("chat message windows", () => {
  const WINDOWS = { message_edit_window: 900, message_delete_window: 900 };

  it("finds nothing when both chat types hold 15 minutes", () => {
    expect(
      chatMessageWindowFindings({ messaging: WINDOWS, team: WINDOWS }),
    ).toEqual([]);
  });

  it("names each window that is unlimited, missing or different", () => {
    expect(
      chatMessageWindowFindings({
        messaging: { message_edit_window: 0, message_delete_window: 3600 },
      }),
    ).toEqual([
      "channel_type:messaging:message_edit_window",
      "channel_type:messaging:message_delete_window",
      "channel_type:team:message_edit_window",
      "channel_type:team:message_delete_window",
    ]);
  });
});
