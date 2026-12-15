/**
 * Import first in a database-tier suite that runs the class-end sweep: it
 * registers the mocks for its edges (Novu and the stale needs-human alert)
 * before the sweep loads.
 */
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/service", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/booking/session-outcome-sweep", () => ({
  ...jest.requireActual("../../../lib/booking/session-outcome-sweep"),
  alertStaleNeedsHuman: jest.fn(async () => undefined),
}));

export {};
