/**
 * @jest-environment node
 */

/**
 * The intended Stream grants, pinned against the shape of the live app's grant maps
 * (read on 2026-12-15): a signed-in user, a channel or call creator and a channel
 * moderator hold no structural power; the server does it as admin.
 */

import {
  CHAT_TYPES_IN_USE,
  UNUSED_CALL_TYPES,
  UNUSED_CHAT_TYPES,
  hardenedUnusedChatTypeGrants,
  hardenedUnusedTypeGrants,
  intendedChatTypeGrants,
  intendedDefaultCallTypeGrants,
} from "../../lib/stream/control-plane-contract";
import { getChannelTypeFromId } from "../../lib/stream-channel-ids";

type Grants = Record<string, string[]>;

/** The live `team` grants for the end-user roles, trimmed to what the contract touches. */
const LIVE_TEAM = (): Grants => ({
  user: [
    "create-channel",
    "delete-channel-owner",
    "mute-channel-owner",
    "read-channel-owner",
    "recreate-channel-owner",
    "remove-own-channel-membership-owner",
    "truncate-channel-owner",
    "update-channel-members-owner",
    "update-channel-owner",
  ],
  channel_member: ["read-channel", "create-message", "mute-channel"],
  channel_moderator: [
    "ban-channel-member",
    "delete-message",
    "pin-message",
    "read-message-flags",
    "update-channel",
    "update-channel-cooldown",
    "update-channel-frozen",
    "update-channel-members",
  ],
  admin: ["create-channel", "truncate-channel", "update-channel-members"],
});

/** The live `messaging` grants: the five creator grants are already gone there. */
const LIVE_MESSAGING = (): Grants => ({
  ...LIVE_TEAM(),
  user: [
    "create-channel",
    "mute-channel-owner",
    "read-channel-owner",
    "remove-own-channel-membership-owner",
  ],
});

const STRUCTURAL_CHANNEL_GRANTS = [
  "create-channel",
  "truncate-channel",
  "delete-channel",
  "recreate-channel",
  "update-channel",
  "update-channel-members",
  "update-channel-frozen",
];
const holdsStructural = (perms: string[] = []) =>
  perms.filter((p) =>
    STRUCTURAL_CHANNEL_GRANTS.some(
      (base) => p === base || p === `${base}-owner` || p === `${base}-any-team`,
    ),
  );

describe("chat types in use", () => {
  it("are messaging and team", () => {
    expect([...CHAT_TYPES_IN_USE]).toEqual(["messaging", "team"]);
  });

  it.each([
    ["messaging", LIVE_MESSAGING],
    ["team", LIVE_TEAM],
  ])(
    "%s: a user creates no channel and a creator holds no structural grant",
    (_type, live) => {
      const intended = intendedChatTypeGrants(live());
      expect(holdsStructural(intended.user)).toEqual([]);
      expect(intended.user).toEqual([
        "mute-channel-owner",
        "read-channel-owner",
        "remove-own-channel-membership-owner",
      ]);
    },
  );

  it("strips a scoped create-channel too", () => {
    const intended = intendedChatTypeGrants({
      user: ["create-channel-any-team", "read-channel"],
    });
    expect(intended.user).toEqual(["read-channel"]);
  });

  it("channel_moderator keeps message moderation and loses the three structural grants", () => {
    const intended = intendedChatTypeGrants(LIVE_TEAM());
    expect(intended.channel_moderator).toEqual([
      "ban-channel-member",
      "delete-message",
      "pin-message",
      "read-message-flags",
      "update-channel-cooldown",
    ]);
  });

  it("keeps every other role as it is", () => {
    const live = LIVE_TEAM();
    const intended = intendedChatTypeGrants(live);
    expect(intended.channel_member).toEqual(live.channel_member);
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

  it("a moderator collaborator (channel_moderator) cannot change members, settings or freeze a session chat", () => {
    const moderator = intendedChatTypeGrants(LIVE_TEAM()).channel_moderator;
    expect(moderator).toContain("delete-message");
    for (const perm of [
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

  it("audio_call and agent lose reach and billable grants", () => {
    const hardened = hardenedUnusedTypeGrants({
      user: [
        "create-call",
        "join-call",
        "start-recording",
        "start-transcription",
        "start-broadcasting",
        "update-call-owner",
        "read-call",
      ],
      call_member: ["join-call-any-team", "end-call", "read-call"],
    });
    expect(hardened.user).toEqual(["update-call-owner", "read-call"]);
    expect(hardened.call_member).toEqual(["end-call", "read-call"]);
  });
});

describe("the default call type", () => {
  /** The live `default` grants for `user` and `call_member`. */
  const LIVE_DEFAULT = (): Grants => ({
    user: [
      "create-call-reaction",
      "mute-users-owner",
      "pin-call-track-owner",
      "read-call",
      "remove-call-member-owner",
      "send-audio",
      "update-call-member-owner",
      "update-call-owner",
      "update-call-settings-owner",
    ],
    call_member: [
      "join-call",
      "join-call-any-team",
      "mute-users-owner",
      "pin-call-track-owner",
      "remove-call-member-owner",
      "update-call-member-owner",
      "update-call-owner",
      "update-call-permissions-owner",
      "update-call-settings-owner",
    ],
  });

  const STRUCTURE =
    /^(update-call|update-call-settings|update-call-permissions|update-call-member|remove-call-member)(-owner|-any-team)?$/;

  it("user and call_member hold no update-call or member grant in any scope", () => {
    const intended = intendedDefaultCallTypeGrants({
      ...LIVE_DEFAULT(),
      user: [
        ...LIVE_DEFAULT().user,
        "update-call",
        "update-call-permissions-any-team",
        "remove-call-member",
      ],
    });
    for (const role of ["user", "call_member"]) {
      expect(intended[role].filter((p) => STRUCTURE.test(p))).toEqual([]);
    }
  });

  it("the creator keeps mute and pin, which the host's client uses", () => {
    const intended = intendedDefaultCallTypeGrants(LIVE_DEFAULT());
    for (const role of ["user", "call_member"]) {
      expect(intended[role]).toContain("mute-users-owner");
      expect(intended[role]).toContain("pin-call-track-owner");
    }
    expect(intended.call_member).toContain("join-call");
  });

  it("leaves co_presenter as it is", () => {
    const coPresenter = ["join-call", "mute-users", "pin-call-track"];
    expect(
      intendedDefaultCallTypeGrants({
        ...LIVE_DEFAULT(),
        co_presenter: coPresenter,
      }).co_presenter,
    ).toEqual(coPresenter);
  });
});
