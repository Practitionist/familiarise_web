/**
 * Imported for its effect, ahead of a booking PATCH route: the rate limit
 * passes, and the direct-message channel, the Stream logger and the Stream
 * organisation lookup the route reaches are inert.
 */
import { vi } from "vitest";
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  eventMutationLimiter: {},
}));
vi.mock("../../lib/stream-logger", () => ({ streamLogger: {} }));
vi.mock("../../lib/stream-utils", () => ({ bookingOrgId: vi.fn() }));
