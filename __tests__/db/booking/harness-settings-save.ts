/**
 * Import first in a database-tier suite that drives the expert's settings
 * saves or the weekly zone conversion: it registers the signed-in user
 * (`sessionUser`), a no-op public cache purge and the one-shot hook before the
 * routes' transactions (`nextTransactionHook`) before any of those modules load.
 */
jest.mock("../../../lib/auth-server", () => ({
  getSession: async () => ({
    user: jest.requireActual("./harness-edges").sessionUser.current,
  }),
}));
jest.mock("../../../lib/data/public-cache", () => ({
  purgeExpertSurfaces: () => undefined,
}));
jest.mock("../../../lib/db/serializable-retry", () =>
  jest.requireActual("./harness-edges").serializableRetryWithHookMock(),
);

export {};
