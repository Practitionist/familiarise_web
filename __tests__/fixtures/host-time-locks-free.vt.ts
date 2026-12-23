/**
 * Imported for its effect, ahead of the module under test: the database's
 * host-time locks find every atom free.
 */
import { vi } from "vitest";
vi.mock("../../lib/booking/allocation/host-time-locks", async () =>
  (
    await vi.importActual<typeof import("./lock-mocks.vt")>("./lock-mocks.vt")
  ).hostTimeLocksModule(),
);
