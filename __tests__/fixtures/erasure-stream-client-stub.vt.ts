/** Stands in for lib/stream-client in erasure suites: Stream is configured and every call succeeds. */
import { vi } from "vitest";
export const isStreamConfigured = vi.fn(() => true);
export const isExpectedStreamError = vi.fn(() => false);
export const getStreamChatClient = vi.fn(function () {
  return {
    revokeUserToken: vi.fn(async function () {
      return {};
    }),
    deleteUsers: vi.fn(async function () {
      return {};
    }),
    queryChannels: vi.fn(async () => []),
  };
});
