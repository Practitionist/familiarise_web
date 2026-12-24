/**
 * Import first in a database-tier suite that runs the class-end sweep: it
 * registers the mocks for its edges (Novu and the stale needs-human alert)
 * before the sweep loads.
 */
import { vi } from "vitest";
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/booking/session-outcome-sweep", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/session-outcome-sweep")
  >("../../../lib/booking/session-outcome-sweep")),
  alertStaleNeedsHuman: vi.fn(async () => undefined),
}));

export {};
