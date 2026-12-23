/**
 * Imported for its effect, ahead of the module under test: the erasure's
 * outbound webhook, seat release and Sentry report do nothing.
 */
import { vi } from "vitest";
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: vi.fn(async () => undefined),
}));
vi.mock("../../lib/api/organizations/seat-count", () => ({
  releaseSeatsForTerminatedAssignments: vi.fn(async () => undefined),
}));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));
