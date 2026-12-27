/**
 * Import first in a database-tier suite that drives the cancel route, the seat
 * doors or the moderation cancel: it registers the mocks for their edges (the
 * signed-in user, the rate limiter, Novu, Stream chat revocation) before any of
 * those modules load.
 */
import { vi } from "vitest";
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).authAsSessionUser(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-session")>(
      "./harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

export {};
