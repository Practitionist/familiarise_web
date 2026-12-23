/**
 * Import first in a database-tier suite that walks a platform incident: it
 * registers the mocks for its edges (notice flushing and the Stream channel)
 * before the walk loads.
 */
import { vi } from "vitest";
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/stream-client")>(
    "../../../lib/stream-client",
  )),
  isStreamConfigured: () => false,
}));
vi.mock("../../../lib/stream/event-channel-service", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/stream/event-channel-service")
  >("../../../lib/stream/event-channel-service")),
  removeUsersFromEventChannel: vi.fn(async function () {
    return { failedUserIds: [] };
  }),
}));

export {};
