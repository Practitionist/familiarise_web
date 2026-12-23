/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockGetChannelType = vi.hoisted(() => vi.fn());
const mockUpdateChannelType = vi.hoisted(() => vi.fn());

vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: vi.fn(() => true),
  getStreamChatClient: vi.fn(function () {
    return {
      getChannelType: mockGetChannelType,
      updateChannelType: mockUpdateChannelType,
    };
  }),
}));

import {
  CHANNEL_CREATOR_REVOKED_GRANTS,
  CHANNEL_MODERATOR_REVOKED_GRANTS,
} from "../../lib/stream/control-plane-contract";
import { ensureChatTypeGrants } from "../../scripts/stream/ensure-chat-type-grants";
import {
  CHANNEL_MODERATOR_KEPT as MODERATOR_KEPT,
  INTENDED_CHAT_USER as USER_KEPT,
} from "../fixtures/stream-live-grants";

type Grants = Record<string, string[]>;
const ADMIN = ["create-channel", "truncate-channel", "update-channel-members"];

const live = (): Grants => ({
  user: [...USER_KEPT, "create-channel", ...CHANNEL_CREATOR_REVOKED_GRANTS],
  channel_moderator: [...MODERATOR_KEPT, ...CHANNEL_MODERATOR_REVOKED_GRANTS],
  admin: ADMIN,
});
const intended = (): Grants => ({
  user: USER_KEPT,
  channel_moderator: MODERATOR_KEPT,
  admin: ADMIN,
});

/** A Stream fake that stores what each role was last written as, per type. */
function statefulStream(initial: Record<string, Grants>) {
  const stored = structuredClone(initial);
  mockGetChannelType.mockImplementation(async function (type: string) {
    return {
      grants: structuredClone(stored[type]),
    };
  });
  mockUpdateChannelType.mockImplementation(
    async (type: string, { grants }: { grants: Grants }) => {
      Object.assign(stored[type], grants);
      return {};
    },
  );
  return stored;
}

beforeEach(() => vi.clearAllMocks());

describe("ensureChatTypeGrants", () => {
  it("writes nothing on a dry run", async () => {
    statefulStream({ messaging: live(), team: live() });
    expect(await ensureChatTypeGrants({ apply: false })).toBe(0);
    expect(mockUpdateChannelType).not.toHaveBeenCalled();
  });

  it("applies both types in use, writing only the roles that change", async () => {
    const stored = statefulStream({ messaging: live(), team: live() });
    expect(await ensureChatTypeGrants({ apply: true })).toBe(0);
    for (const type of ["messaging", "team"]) {
      expect(mockUpdateChannelType).toHaveBeenCalledWith(type, {
        grants: { user: USER_KEPT, channel_moderator: MODERATOR_KEPT },
      });
      expect(stored[type]).toEqual(intended());
    }
  });

  it("fails when Stream still stores a revoked grant after the write", async () => {
    mockGetChannelType.mockResolvedValue({ grants: live() });
    expect(await ensureChatTypeGrants({ apply: true })).toBe(1);
  });

  it("is a no-op when the grants are already intended", async () => {
    statefulStream({ messaging: intended(), team: intended() });
    expect(await ensureChatTypeGrants({ apply: true })).toBe(0);
    expect(mockUpdateChannelType).not.toHaveBeenCalled();
  });
});
