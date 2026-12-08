/**
 * Imported for its effect, ahead of a booking PATCH route: the rate limit
 * passes, and the direct-message channel, the Stream logger and the Stream
 * organisation lookup the route reaches are inert.
 */
jest.mock("../../lib/rate-limit", () => ({
  applyRateLimit: jest.fn(async () => null),
  eventMutationLimiter: {},
}));
jest.mock("../../actions/stream/chat/channel.action", () => ({
  createDirectMessageChannel: jest.fn(),
}));
jest.mock("../../lib/stream-logger", () => ({ streamLogger: {} }));
jest.mock("../../lib/stream-utils", () => ({ bookingOrgId: jest.fn() }));
