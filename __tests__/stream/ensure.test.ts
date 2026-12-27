/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockEnsureAppSettings = vi.hoisted(() => vi.fn());
const mockEnsureCallTypeGrants = vi.hoisted(() => vi.fn());
const mockHardenUnusedTypes = vi.hoisted(() => vi.fn());
const mockEnsureChatTypeGrants = vi.hoisted(() => vi.fn());
const mockGetCallType = vi.hoisted(() => vi.fn());
const mockUpdateCallType = vi.hoisted(() => vi.fn());
const mockGetAppSettings = vi.hoisted(() => vi.fn());
const mockUpdateChannelType = vi.hoisted(() => vi.fn());
const mockUpdateAppSettings = vi.hoisted(() => vi.fn());
const mockGetChannelType = vi.hoisted(() => vi.fn());

vi.mock("../../scripts/stream/ensure-app-settings", () => ({
  ensureAppSettings: (...a: unknown[]) => mockEnsureAppSettings(...a),
}));

vi.mock("../../scripts/stream/ensure-call-type-grants", () => ({
  ensureCallTypeGrants: (...a: unknown[]) => mockEnsureCallTypeGrants(...a),
}));

vi.mock("../../scripts/stream/ensure-chat-type-grants", () => ({
  ensureChatTypeGrants: (...a: unknown[]) => mockEnsureChatTypeGrants(...a),
}));

vi.mock("../../scripts/stream/harden-unused-types", () => ({
  hardenUnusedTypes: (...a: unknown[]) => mockHardenUnusedTypes(...a),
}));

vi.mock("../../lib/stream-client", () => ({
  isStreamConfigured: vi.fn(() => true),
  getStreamChatClient: vi.fn(function () {
    return {
      getAppSettings: (...a: unknown[]) => mockGetAppSettings(...a),
      getChannelType: (...a: unknown[]) => mockGetChannelType(...a),
      updateChannelType: (...a: unknown[]) => mockUpdateChannelType(...a),
      updateAppSettings: (...a: unknown[]) => mockUpdateAppSettings(...a),
    };
  }),
  getStreamVideoClient: vi.fn(function () {
    return {
      video: {
        getCallType: (...a: unknown[]) => mockGetCallType(...a),
        updateCallType: (...a: unknown[]) => mockUpdateCallType(...a),
      },
    };
  }),
}));

import { TARGET_INACTIVITY_TIMEOUT_SECONDS } from "../../lib/stream/control-plane-contract";
import {
  ensureChatMessageWindows,
  ensureDefaultCallTypeSettings,
  ensureStreamConfig,
} from "../../scripts/stream/ensure";

const UNLIMITED = { message_edit_window: 0, message_delete_window: 0 };
const WINDOWED = { message_edit_window: 900, message_delete_window: 900 };

beforeEach(() => {
  vi.clearAllMocks();
  mockEnsureAppSettings.mockResolvedValue(0);
  mockEnsureCallTypeGrants.mockResolvedValue(0);
  mockHardenUnusedTypes.mockResolvedValue(0);
  mockEnsureChatTypeGrants.mockResolvedValue(0);
  mockGetCallType
    .mockResolvedValueOnce({
      name: "default",
      settings: { session: { inactivity_timeout_seconds: 60 } },
    })
    .mockResolvedValueOnce({
      name: "default",
      settings: {
        session: {
          inactivity_timeout_seconds: TARGET_INACTIVITY_TIMEOUT_SECONDS,
        },
      },
    });
  mockUpdateCallType.mockResolvedValue({});
  mockGetChannelType.mockReset().mockResolvedValue(WINDOWED);
  const reminders = (on: boolean, interval: number) => ({
    app: {
      reminders_interval: interval,
      channel_configs: { messaging: { reminders: on, read_events: true } },
    },
  });
  mockGetAppSettings
    .mockResolvedValueOnce(reminders(false, 300))
    .mockResolvedValue(reminders(true, 1800));
});

describe("scripts/stream/ensure", () => {
  it("runs all seven ensure steps in sequence", async () => {
    const code = await ensureStreamConfig({
      apply: true,
      additive: false,
      deployConfirmed: true,
    });

    expect(code).toBe(0);
    expect(mockEnsureAppSettings).toHaveBeenCalledWith({ apply: true });
    expect(mockEnsureCallTypeGrants).toHaveBeenCalledWith({
      apply: true,
      additive: false,
      restore: false,
      deployConfirmed: true,
    });
    expect(mockHardenUnusedTypes).toHaveBeenCalledWith({ apply: true });
    expect(mockEnsureChatTypeGrants).toHaveBeenCalledWith({ apply: true });
    expect(mockUpdateCallType).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "default",
        settings: expect.objectContaining({
          session: { inactivity_timeout_seconds: 300 },
        }),
      }),
    );
    expect(mockUpdateCallType).toHaveBeenCalledTimes(1);
    expect(mockUpdateChannelType).toHaveBeenCalledWith("messaging", {
      reminders: true,
      read_events: true,
    });
    expect(mockUpdateAppSettings).toHaveBeenCalledWith({
      reminders_interval: 1800,
    });
  });

  it("is a no-op when session.inactivity_timeout_seconds is already 300", async () => {
    mockGetCallType.mockReset();
    mockGetCallType.mockResolvedValue({
      name: "default",
      settings: { session: { inactivity_timeout_seconds: 300 } },
    });

    const code = await ensureDefaultCallTypeSettings({ apply: true });

    expect(code).toBe(0);
    expect(mockUpdateCallType).not.toHaveBeenCalled();
  });

  it("stops early if an earlier step returns a non-zero exit code", async () => {
    mockEnsureCallTypeGrants.mockResolvedValue(1);

    const code = await ensureStreamConfig({
      apply: true,
      additive: false,
      deployConfirmed: true,
    });

    expect(code).toBe(1);
    expect(mockHardenUnusedTypes).not.toHaveBeenCalled();
  });
});

describe("ensureChatMessageWindows", () => {
  /** Stores each write, so the verifying re-read sees it. */
  function statefulTypes() {
    const stored: Record<string, typeof UNLIMITED> = {
      messaging: { ...UNLIMITED },
      team: { ...UNLIMITED },
    };
    mockGetChannelType.mockImplementation(async (type: string) => stored[type]);
    mockUpdateChannelType.mockImplementation(
      async (type: string, patch: typeof UNLIMITED) => {
        Object.assign(stored[type], patch);
        return {};
      },
    );
  }

  it("writes nothing on a dry run", async () => {
    statefulTypes();
    expect(await ensureChatMessageWindows({ apply: false })).toBe(0);
    expect(mockUpdateChannelType).not.toHaveBeenCalled();
  });

  it("applies both windows to both chat types", async () => {
    statefulTypes();
    expect(await ensureChatMessageWindows({ apply: true })).toBe(0);
    expect(mockUpdateChannelType.mock.calls).toEqual([
      ["messaging", WINDOWED],
      ["team", WINDOWED],
    ]);
  });

  it("fails when Stream does not store the windows", async () => {
    mockGetChannelType.mockResolvedValue(UNLIMITED);
    expect(await ensureChatMessageWindows({ apply: true })).toBe(1);
  });
});
