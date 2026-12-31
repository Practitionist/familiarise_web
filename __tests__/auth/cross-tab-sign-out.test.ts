/**
 * @vitest-environment jsdom
 */

/**
 * Sign-out across tabs is one BroadcastChannel message: the signing-out tab
 * posts it after the server confirmed, or before it leaves without an answer, and a receiving tab only clears
 * local state and navigates; it never calls sign-out again.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
const mockSignOut = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-client", () => ({
  __esModule: true,
  signOut: (...a: unknown[]) => mockSignOut(...a),
}));
vi.mock("../../lib/stream/disconnect", () => ({
  __esModule: true,
  disconnectStreamClients: vi.fn(async () => {}),
}));
vi.mock("../../lib/observability/identity", () => ({
  __esModule: true,
  clearSentryIdentity: vi.fn(),
}));

type Listener = (event: MessageEvent<unknown>) => void;
const channels: FakeChannel[] = [];
const posted: unknown[] = [];

class FakeChannel {
  onmessage: Listener | null = null;
  closed = false;
  constructor(readonly name: string) {
    channels.push(this);
  }
  postMessage(data: unknown) {
    posted.push(data);
    for (const other of channels) {
      if (other !== this && !other.closed && other.name === this.name) {
        other.onmessage?.({ data } as MessageEvent<unknown>);
      }
    }
  }
  close() {
    this.closed = true;
  }
}

import {
  isSigningOut,
  signInHref,
  signOutEverywhere,
  subscribeToSignOut,
} from "../../lib/auth/sign-out";

beforeAll(() => {
  (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = FakeChannel;
  // jsdom does not implement navigation; it only logs. Keep the output clean.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(() => {
  channels.length = 0;
  posted.length = 0;
  mockSignOut.mockReset();
});

it("marks this tab as signing out before anything asynchronous runs", () => {
  expect(isSigningOut()).toBe(false);
  void signOutEverywhere("/");
  expect(isSigningOut()).toBe(true);
});

it("stops claiming the tab once the browser brings the page back from its history", () => {
  void signOutEverywhere("/");
  const restored = new Event("pageshow");
  Object.defineProperty(restored, "persisted", { value: true });

  window.dispatchEvent(restored);

  expect(isSigningOut()).toBe(false);
});

describe("cross-tab sign-out", () => {
  it("posts exactly one signed-out message, after the server confirmed", async () => {
    const received = vi.fn();
    const unsubscribe = subscribeToSignOut(received);
    mockSignOut.mockImplementation(
      ({ fetchOptions }: { fetchOptions: { onSuccess: () => void } }) =>
        fetchOptions.onSuccess(),
    );

    await signOutEverywhere("/auth/signin");

    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([{ type: "signed-out" }]);
    expect(received).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("does not broadcast when the server sign-out failed", async () => {
    mockSignOut.mockResolvedValue({ error: { status: 500 } });
    await signOutEverywhere("/auth/signin");
    expect(posted).toEqual([]);
  });

  it("tells the other tabs before leaving when the server has not answered in time", async () => {
    vi.useFakeTimers();
    try {
      mockSignOut.mockReturnValue(new Promise(() => {}));
      const done = signOutEverywhere("/auth/signin");
      await vi.advanceTimersByTimeAsync(4_900);
      expect(posted).toEqual([]);
      await vi.advanceTimersByTimeAsync(100);
      await done;
      expect(posted).toEqual([{ type: "signed-out" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores unrelated messages on the channel", () => {
    const received = vi.fn();
    const unsubscribe = subscribeToSignOut(received);
    new FakeChannel("auth").postMessage({ type: "something-else" });
    expect(received).not.toHaveBeenCalled();
    unsubscribe();
  });
});

describe("signInHref", () => {
  it("returns to the current page after a revocation", () => {
    window.history.pushState({}, "", "/dashboard/expert/c1/home?tab=2");
    expect(signInHref("session-revoked")).toBe(
      "/auth/signin?reason=session-revoked&callbackUrl=%2Fdashboard%2Fexpert%2Fc1%2Fhome%3Ftab%3D2",
    );
  });

  it("never loops back into /auth", () => {
    window.history.pushState({}, "", "/auth/signin");
    expect(signInHref()).toBe("/auth/signin");
  });
});
