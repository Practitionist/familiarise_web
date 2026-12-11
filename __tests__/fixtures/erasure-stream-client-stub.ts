/** Stands in for lib/stream-client in erasure suites: Stream is configured and every call succeeds. */
export const isStreamConfigured = jest.fn(() => true);
export const isExpectedStreamError = jest.fn(() => false);
export const getStreamChatClient = jest.fn(() => ({
  revokeUserToken: jest.fn(async () => ({})),
  deleteUsers: jest.fn(async () => ({})),
  queryChannels: jest.fn(async () => []),
}));
