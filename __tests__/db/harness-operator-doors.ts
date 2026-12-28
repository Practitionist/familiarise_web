/**
 * What a back-office door needs around it on the database tier: the person in `signedIn`, an open site and no notices.
 * Import it before the route under test, because a mock only reaches modules loaded after it.
 */
import { vi } from "vitest";

vi.mock("../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("./harness-signed-in")>(
      "./harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("./harness-signed-in")>(
      "./harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../lib/maintenance-cron", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-cron")>(
    "../../lib/maintenance-cron",
  )),
  readMaintenancePhase: async () => "OFF",
}));
vi.mock("../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../fixtures/noop-module")>(
      "../fixtures/noop-module",
    )
  ).noopModule(),
);
