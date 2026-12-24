/**
 * A module whose every export is one async no-op answering `answer` (`[]` by
 * default), for a `vi.mock` factory that silences an edge (Novu, email) in
 * the database tier.
 */
import { vi } from "vitest";
export function noopModule(answer: unknown = []): object {
  const noop = vi.fn(async () => answer);
  return new Proxy(
    {},
    {
      // Vitest refuses a read of an export the mock does not have.
      has: (_target, prop) => prop !== "then",
      // Not a thenable, so a dynamic import of the mocked module resolves.
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
}
