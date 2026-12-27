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

/** The module's other exports: read by code these suites pass through, and never working here. */
const notStubbed = undefined;
export {
  notStubbed as generateChatToken,
  notStubbed as generateVideoToken,
  notStubbed as getStreamApiKey,
  notStubbed as getStreamCircuitStatus,
  notStubbed as getStreamVideoClient,
  notStubbed as isClientInitialized,
  notStubbed as isRateLimitError,
  notStubbed as isStreamBillingError,
  notStubbed as isStreamQuotaError,
  notStubbed as resetClients,
  notStubbed as STREAM_QUOTA_RETRY_AFTER_SECONDS,
  notStubbed as streamErrorCode,
  notStubbed as streamHttpStatus,
  notStubbed as streamQuotaRefusal,
  notStubbed as StreamUnavailableError,
  notStubbed as validateStreamConfig,
  notStubbed as withStreamCircuitBreaker,
};
