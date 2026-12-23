/**
 * Imported for its effect, ahead of the module under test: host slot batches
 * lock nothing and every host and collaborator is available.
 */
import { vi } from "vitest";
vi.mock("../../lib/booking/host-slot-batch", () => ({
  acceptedCohostProfileIds: async () => [],
  assertBatchCoversSessions: async () => {},
  hostBatchEntries: () => [],
  lockHostBatchInTx: async () => {},
  lockPlanForMove: async () => {},
  withHostSlotBatch: (_entries: unknown, run: (renew: () => void) => unknown) =>
    run(() => {}),
}));
vi.mock("../../lib/collaborators/availability", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/collaborators/availability")
  >("../../lib/collaborators/availability")),
  assertCollaboratorsAvailableForWindows: async () => {},
  assertConsultantAvailableForWindows: async () => {},
}));
