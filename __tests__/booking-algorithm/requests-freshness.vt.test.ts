/**
 * The Requests freshness badge, and the shared poller honouring a custom
 * interval with a hidden-tab pause.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./setup.vt";

import { createAvailabilityPoller } from "@/lib/scheduling/availabilityPolling";
import { requestsFreshnessBadge } from "@/lib/scheduling/requestsFreshness";

const CUSTOM_INTERVAL_MS = 45_000;

describe("requestsFreshnessBadge", () => {
  it("is silent when the polled total matches, names new rows, and flags a drop", () => {
    expect(requestsFreshnessBadge(4, 4)).toBeNull();
    expect(requestsFreshnessBadge(4, 7)).toBe("3 new");
    expect(requestsFreshnessBadge(4, 2)).toBe("List changed");
    // Equal totals hide a swap (one allocated, one new); the top row tells.
    expect(requestsFreshnessBadge(4, 4, true)).toBe("List changed");
    expect(requestsFreshnessBadge(4, 7, true)).toBe("3 new");
  });
});

describe("poller with a custom interval", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("ticks at the 45 s interval, not the poller's 60 s default, and never while hidden", async () => {
    let visibility: DocumentVisibilityState = "visible";
    const fetch = vi.fn(() => Promise.resolve());
    const poller = createAvailabilityPoller({
      isEnabled: () => true,
      visibilityState: () => visibility,
      msSinceLastFetch: () => 0,
      inFlight: () => null,
      fetch,
      intervalMs: CUSTOM_INTERVAL_MS,
    });

    // Async advances flush the fetch continuation that re-arms the next
    // tick, so the hidden branch below cancels a real pending poll.
    poller.arm();
    await vi.advanceTimersByTimeAsync(CUSTOM_INTERVAL_MS - 1);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    visibility = "hidden";
    poller.onVisibilityChange();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(CUSTOM_INTERVAL_MS * 3);
    expect(fetch).toHaveBeenCalledTimes(1);

    poller.dispose();
  });
});
