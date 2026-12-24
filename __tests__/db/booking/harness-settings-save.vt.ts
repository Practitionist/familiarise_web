/**
 * Import first in a database-tier suite that drives the expert's settings
 * saves or the weekly zone conversion: it registers the signed-in user
 * (`sessionUser`), a no-op public cache purge and the one-shot hook before the
 * routes' transactions (`nextTransactionHook`) before any of those modules load.
 */
import { vi } from "vitest";
vi.mock("../../../lib/auth-server", () => ({
  getSession: async () => ({
    user: (
      await vi.importActual<typeof import("./harness-edges.vt")>(
        "./harness-edges.vt",
      )
    ).sessionUser.current,
  }),
}));
vi.mock("../../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: () => undefined,
}));
vi.mock("../../../lib/db/serializable-retry", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).serializableRetryWithHookMock(),
);

export {};
