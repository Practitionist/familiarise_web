/**
 * @jest-environment node
 */

const mockGetCallType = jest.fn();
const mockUpdateCallType = jest.fn();
const mockGetChannelType = jest.fn();
const mockUpdateChannelType = jest.fn();

jest.mock("node:fs", () => ({
  mkdirSync: jest.fn(),
  writeFileSync: jest.fn(),
}));
jest.mock("../../lib/stream-client", () => ({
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
  BILLABLE_PERMISSIONS,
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

  it("strips all 19 billable permissions", () => {
    const expectedBillable = [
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
    expect(BILLABLE_PERMISSIONS).toHaveLength(19);
    for (const perm of expectedBillable) {
      expect(BILLABLE_PERMISSIONS).toContain(perm);
    }
  });

  it("matches -owner and -any-team suffix variants via matchesPermissionWithScope", () => {
    expect(
      matchesPermissionWithScope("start-recording", BILLABLE_PERMISSIONS),
    ).toBe(true);
    expect(
      matchesPermissionWithScope("start-recording-owner", BILLABLE_PERMISSIONS),
    ).toBe(true);
    expect(
      matchesPermissionWithScope(
        "start-rtmp-broadcasts-any-team",
        BILLABLE_PERMISSIONS,
      ),
    ).toBe(true);
    expect(
      matchesPermissionWithScope(
        "enable-noise-cancellation-any-team",
        BILLABLE_PERMISSIONS,
      ),
    ).toBe(true);
    expect(matchesPermissionWithScope("send-audio", BILLABLE_PERMISSIONS)).toBe(
      false,
    );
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
    jest.clearAllMocks();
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
    mockGetCallType.mockImplementation(async ({ name }: { name: string }) => ({
      grants: structuredClone(calls[name]),
    }));
    mockUpdateCallType.mockImplementation(
      async ({ name, grants }: { name: string; grants: Grants }) => {
        calls[name] = grants;
      },
    );
    mockGetChannelType.mockImplementation(async (name: string) => ({
      grants: structuredClone(chats[name]),
    }));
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
