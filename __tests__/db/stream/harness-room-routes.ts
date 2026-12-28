/**
 * Import first in a database-tier suite that drives the room routes: it registers the mocks for their edges (the
 * open rooms at Stream, the caller, Novu, the rate limiter, consent) before any of those modules load.
 */
import { vi } from "vitest";
vi.mock("../../../lib/stream-client", async () =>
  (
    await vi.importActual<typeof import("./harness-open-rooms")>(
      "./harness-open-rooms",
    )
  ).openRoomsClient(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/compliance/dpdp")>(
    "../../../lib/compliance/dpdp",
  )),
  checkConsent: async () => true,
}));
vi.mock("../../../actions/stream/chat/user.action", () => ({
  upsertUsersToStream: async () => ({ users: {}, droppedIds: [] }),
}));
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-open-rooms")>(
      "./harness-open-rooms",
    )
  ).callerAuthMock(),
);

export {};
