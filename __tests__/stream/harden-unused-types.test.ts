/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetCallType = vi.hoisted(() => vi.fn());
const mockUpdateCallType = vi.hoisted(() => vi.fn());
const mockGetChannelType = vi.hoisted(() => vi.fn());
const mockUpdateChannelType = vi.hoisted(() => vi.fn());

vi.mock("node:fs", () => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
}));
vi.mock("../../lib/stream-client", () => ({
  getStreamVideoClient: () => ({
    video: { getCallType: mockGetCallType, updateCallType: mockUpdateCallType },
  }),
  getStreamChatClient: () => ({
    getChannelType: mockGetChannelType,
    updateChannelType: mockUpdateChannelType,
  }),
}));

import { STREAM_CALL_TYPE } from "../../lib/stream/call-cid";
import {
  UNUSED_CALL_TYPES,
  UNUSED_CHAT_TYPES,
  STAFF_ROLES,
  hardenedUnusedTypeGrants,
  matchesPermissionWithScope,
} from "../../lib/stream/control-plane-contract";
import { hardenUnusedTypes } from "../../scripts/stream/harden-unused-types";

describe("harden-unused-types", () => {
  it("never targets the call type the app actually uses", () => {
    expect(UNUSED_CALL_TYPES as readonly string[]).not.toContain(
      STREAM_CALL_TYPE,
    );
  });

  it("leaves platform-staff roles alone", () => {
    for (const role of ["admin", "global_admin", "global_read_only"]) {
      expect(STAFF_ROLES).toContain(role);
    }
  });

  it("matches a permission and its -owner and -any-team variants only", () => {
    const base = ["start-recording"];
    for (const perm of [
      "start-recording",
      "start-recording-owner",
      "start-recording-any-team",
    ]) {
      expect(matchesPermissionWithScope(perm, base)).toBe(true);
    }
    expect(matchesPermissionWithScope("stop-recording", base)).toBe(false);
  });

  it("empties every role an end user can hold", () => {
    const roles = ["user", "guest", "anonymous", "call_member", "speaker"];
    const hardened = hardenedUnusedTypeGrants(
      Object.fromEntries(roles.map((r) => [r, ["read-call"]])),
    );
    for (const role of roles) expect(hardened[role]).toEqual([]);
  });
});

describe("hardenUnusedTypes", () => {
  type Grants = Record<string, string[]>;
  let calls: Record<string, Grants>;
  let chats: Record<string, Grants>;

  beforeEach(() => {
    vi.clearAllMocks();
    calls = Object.fromEntries(
      UNUSED_CALL_TYPES.map((t) => [
        t,
        { user: ["create-call", "read-call"], admin: ["create-call"] },
      ]),
    );
    chats = Object.fromEntries(
      UNUSED_CHAT_TYPES.map((t) => [
        t,
        {
          user: ["create-channel"],
          channel_member: ["read-channel"],
          admin: ["create-channel"],
        },
      ]),
    );
    mockGetCallType.mockImplementation(async function ({
      name,
    }: {
      name: string;
    }) {
      return {
        grants: structuredClone(calls[name]),
      };
    });
    mockUpdateCallType.mockImplementation(
      async ({ name, grants }: { name: string; grants: Grants }) => {
        calls[name] = grants;
      },
    );
    mockGetChannelType.mockImplementation(async function (name: string) {
      return {
        grants: structuredClone(chats[name]),
      };
    });
    mockUpdateChannelType.mockImplementation(
      async (name: string, { grants }: { grants: Grants }) => {
        chats[name] = grants;
      },
    );
  });

  it("writes nothing on a dry run", async () => {
    expect(await hardenUnusedTypes({ apply: false })).toBe(0);
    expect(mockUpdateCallType).not.toHaveBeenCalled();
    expect(mockUpdateChannelType).not.toHaveBeenCalled();
  });

  it("hardens every unused call and chat type and verifies the read-back", async () => {
    expect(await hardenUnusedTypes({ apply: true })).toBe(0);
    for (const t of UNUSED_CALL_TYPES) {
      expect(calls[t]).toEqual({ user: [], admin: ["create-call"] });
    }
    for (const t of UNUSED_CHAT_TYPES) {
      expect(chats[t]).toEqual({
        user: [],
        channel_member: [],
        admin: ["create-channel"],
      });
    }
  });

  it("fails when Stream keeps an end-user chat grant after the write", async () => {
    mockUpdateChannelType.mockResolvedValue({});
    expect(await hardenUnusedTypes({ apply: true })).toBe(1);
  });
});
