/**
 * Mobile-safe screen share and the host's mute-everyone control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";

let capabilities: string[] = vi.hoisted(() => []);
const toast = vi.hoisted(() => vi.fn());
const call = vi.hoisted(() => ({ muteAllUsers: vi.fn() }));
let sharingAllowed: boolean | undefined;
let isSharing = false;
const toggleShare = vi.hoisted(() => vi.fn());

vi.mock("../../components/ui/use-toast", () => ({
  toast: (...args: unknown[]) => toast(...args),
  useToast: () => ({ toast }),
}));
vi.mock("@stream-io/video-react-sdk", () => ({
  OwnCapability: { MUTE_USERS: "mute-users" },
  ScreenShareButton: () => <div data-testid="screen-share" />,
  useCall: () => call,
  useCallStateHooks: () => ({
    useCallSettings: () =>
      sharingAllowed === undefined
        ? undefined
        : { screensharing: { enabled: sharingAllowed } },
    useScreenShareState: () => ({
      optimisticIsMute: !isSharing,
      screenShare: { toggle: toggleShare },
    }),
    useHasPermissions: (...wanted: string[]) =>
      wanted.every((capability) => capabilities.includes(capability)),
  }),
}));

import { MuteAllButton } from "../../app/meetings/[id]/components/MuteAllButton";
import { ScreenShareControl } from "../../app/meetings/[id]/components/ScreenShareControl";

const originalMediaDevices = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
);

function setMediaDevices(value: unknown) {
  Object.defineProperty(navigator, "mediaDevices", {
    value,
    configurable: true,
  });
}

afterEach(() => {
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    Reflect.deleteProperty(navigator, "mediaDevices");
  }
});

describe("ScreenShareControl", () => {
  beforeEach(() => {
    sharingAllowed = undefined;
    isSharing = false;
  });

  it("is hidden for everyone when the call's settings turn sharing off", () => {
    setMediaDevices({ getDisplayMedia: vi.fn() });
    sharingAllowed = false;
    render(<ScreenShareControl />);
    expect(screen.queryByTestId("screen-share")).toBeNull();
  });

  it("is shown when the call's settings allow sharing", () => {
    setMediaDevices({ getDisplayMedia: vi.fn() });
    sharingAllowed = true;
    render(<ScreenShareControl />);
    expect(screen.getByTestId("screen-share")).toBeTruthy();
  });

  it("still lets someone stop when sharing was turned off while they shared", () => {
    setMediaDevices({ getDisplayMedia: vi.fn() });
    sharingAllowed = false;
    isSharing = true;
    render(<ScreenShareControl />);
    fireEvent.click(screen.getByText("Stop sharing"));
    expect(toggleShare).toHaveBeenCalledOnce();
  });

  it("is hidden where the browser cannot capture a screen", () => {
    setMediaDevices({});
    const { container } = render(<ScreenShareControl />);
    expect(container.textContent).toBe("");
    expect(screen.queryByTestId("screen-share")).toBeNull();
  });

  it("is hidden when there is no mediaDevices at all", () => {
    setMediaDevices(undefined);
    render(<ScreenShareControl />);
    expect(screen.queryByTestId("screen-share")).toBeNull();
  });

  it("renders the SDK button when getDisplayMedia exists", () => {
    setMediaDevices({ getDisplayMedia: vi.fn() });
    render(<ScreenShareControl />);
    expect(screen.getByTestId("screen-share")).toBeTruthy();
  });
});

describe("MuteAllButton", () => {
  beforeEach(() => {
    call.muteAllUsers.mockReset();
    call.muteAllUsers.mockResolvedValue({});
  });

  it("renders nothing without the mute-users capability", () => {
    capabilities = ["send-audio"];
    render(<MuteAllButton />);
    expect(screen.queryByTestId("mute-all-button")).toBeNull();
  });

  it("asks for confirmation, then mutes everyone's audio and says so", async () => {
    capabilities = ["mute-users"];
    render(<MuteAllButton />);

    fireEvent.click(screen.getByTestId("mute-all-button"));
    expect(call.muteAllUsers).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByTestId("mute-all-confirm"));
    });

    expect(call.muteAllUsers).toHaveBeenCalledWith("audio");
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Everyone is muted" }),
    );
  });

  it("reports a failed mute instead of claiming success", async () => {
    capabilities = ["mute-users"];
    call.muteAllUsers.mockRejectedValueOnce(new Error("nope"));
    render(<MuteAllButton />);

    fireEvent.click(screen.getByTestId("mute-all-button"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("mute-all-confirm"));
    });

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Could not mute everyone",
        variant: "destructive",
      }),
    );
  });
});
