/**
 * @jest-environment node
 */

/**
 * The intended Stream grants, pinned against the shape of the live app's grant maps:
 * a signed-in user, a channel or call creator and a channel moderator hold no
 * structural power; the server does it as admin.
 */

import {
  CHAT_TYPES_IN_USE,
  UNUSED_CALL_TYPES,
  UNUSED_CHAT_TYPES,
  grantDifferences,
  hardenedUnusedChatTypeGrants,
  hardenedUnusedTypeGrants,
  intendedChatTypeGrants,
  intendedDefaultCallTypeGrants,
} from "../../lib/stream/control-plane-contract";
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
  const STRUCTURE =
    /^(update-call|update-call-settings|update-call-permissions|update-call-member|update-call-member-role|remove-call-member)(-owner|-any-team)?$/;

  it("a user or guest who is not a member holds nothing: no read-call, no transcripts", () => {
    const intended = intendedDefaultCallTypeGrants(liveDefaultCallType());
    expect(intended.user).toEqual([]);
    expect(intended.guest).toEqual([]);
  });

  it("call_member holds no structural grant in any scope, and no transcripts", () => {
    const live = liveDefaultCallType();
    const intended = intendedDefaultCallTypeGrants({
      ...live,
      call_member: [
        ...live.call_member,
        "update-call-owner",
        "update-call-member-role-owner",
        "update-call-permissions-any-team",
        "remove-call-member",
      ],
    });
    expect(intended.call_member.filter((p) => STRUCTURE.test(p))).toEqual([]);
    expect(intended.call_member).not.toContain("list-transcriptions");
  });

  it("the creator, a member, keeps mute and pin through call_member, which the host's Mute all uses", () => {
    const intended = intendedDefaultCallTypeGrants(liveDefaultCallType());
    expect(intended.call_member).toEqual(
      expect.arrayContaining([
        "join-call",
        "read-call",
        "mute-users-owner",
        "pin-call-track-owner",
      ]),
    );
  });

  it("co_presenter keeps publish, mute and pin and loses transcripts", () => {
    const coPresenter = ["join-call", "mute-users", "pin-call-track"];
    expect(
      intendedDefaultCallTypeGrants({
        ...liveDefaultCallType(),
        co_presenter: [...coPresenter, "list-transcriptions"],
      }).co_presenter,
    ).toEqual(coPresenter);
  });
});
