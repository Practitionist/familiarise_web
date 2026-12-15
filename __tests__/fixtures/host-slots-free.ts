/**
 * Imported for its effect, ahead of the module under test: host slot batches
 * lock nothing and every host and collaborator is available.
 */
jest.mock("../../lib/booking/host-slot-batch", () => ({
  acceptedCohostProfileIds: async () => [],
  assertBatchCoversSessions: async () => {},
  hostBatchEntries: () => [],
  lockHostBatchInTx: async () => {},
  lockPlanForMove: async () => {},
  withHostSlotBatch: (_entries: unknown, run: (renew: () => void) => unknown) =>
    run(() => {}),
}));
jest.mock("../../lib/collaborators/availability", () => ({
  ...jest.requireActual("../../lib/collaborators/availability"),
  assertCollaboratorsAvailableForWindows: async () => {},
  assertConsultantAvailableForWindows: async () => {},
}));
