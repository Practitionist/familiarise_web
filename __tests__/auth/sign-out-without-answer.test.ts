/**
 * @vitest-environment node
 */
/** Signing out never leaves the person on the signed-in page, whatever the server or the sockets do. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSignOut = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-client", () => ({ signOut: mockSignOut }));
vi.mock("../../lib/auth-remembered", () => ({ forgetAuthState: vi.fn() }));
vi.mock("../../lib/stream/disconnect", () => ({
  disconnectStreamClients: vi.fn(async () => {}),
}));
vi.mock("../../lib/observability/identity", () => ({
  clearSentryIdentity: vi.fn(),
}));

import { signOutEverywhere } from "../../lib/auth/sign-out";
import { disconnectStreamClients } from "../../lib/stream/disconnect";

describe("a sign-out the server does not answer", () => {
  const replace = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal("window", { location: { replace }, addEventListener() {} });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("still leaves when the request never reached it", async () => {
    mockSignOut.mockRejectedValue(new TypeError("Failed to fetch"));

    await signOutEverywhere("/");

    expect(replace).toHaveBeenCalledWith("/");
  });

  it("leaves for the same place when the answer stalls, and only once", async () => {
    let answer = () => {};
    mockSignOut.mockImplementation(
      ({ fetchOptions }: { fetchOptions: { onSuccess: () => void } }) =>
        new Promise<void>((resolve) => {
          answer = () => {
            fetchOptions.onSuccess();
            resolve();
          };
        }),
    );

    const done = signOutEverywhere("/");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(replace).toHaveBeenCalledWith("/");

    answer();
    await done;
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("does not wait for the live sockets to close", async () => {
    vi.mocked(disconnectStreamClients).mockReturnValueOnce(
      new Promise(() => {}),
    );
    mockSignOut.mockResolvedValue(undefined);

    void signOutEverywhere("/");
    await vi.advanceTimersByTimeAsync(3_000);

    expect(mockSignOut).toHaveBeenCalledTimes(1);
  });
});
