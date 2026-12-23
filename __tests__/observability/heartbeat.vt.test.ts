/**
 * @vitest-environment node
 *
 * A Better Stack heartbeat ping never throws: `/fail` marks an explicit
 * failure, and a non-2xx or a thrown fetch is `ping-failed`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { pingBetterStackHeartbeat } from "@/lib/observability/heartbeat";

const URL_ = "https://uptime.betterstack.com/api/v1/heartbeat/abc";
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 }));
  global.fetch = fetchMock;
});

describe("pingBetterStackHeartbeat", () => {
  it("does not call out when the URL is unset or blank", async () => {
    await expect(pingBetterStackHeartbeat(undefined, true)).resolves.toBe(
      "not-configured",
    );
    await expect(pingBetterStackHeartbeat("  ", false)).resolves.toBe(
      "not-configured",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("pings the URL on ok, uncached and bounded", async () => {
    await expect(pingBetterStackHeartbeat(URL_, true)).resolves.toBe("pinged");
    expect(fetchMock).toHaveBeenCalledWith(URL_, {
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
  });

  it("pings /fail on a failure, without keeping any trailing slash", async () => {
    await expect(pingBetterStackHeartbeat(`${URL_}///`, false)).resolves.toBe(
      "pinged-fail",
    );
    expect(fetchMock).toHaveBeenCalledWith(`${URL_}/fail`, expect.anything());
  });

  it("reports a non-2xx or a thrown fetch as ping-failed", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(pingBetterStackHeartbeat(URL_, true)).resolves.toBe(
      "ping-failed",
    );
    fetchMock.mockRejectedValueOnce(
      new DOMException("timeout", "TimeoutError"),
    );
    await expect(pingBetterStackHeartbeat(URL_, false)).resolves.toBe(
      "ping-failed",
    );
  });
});
