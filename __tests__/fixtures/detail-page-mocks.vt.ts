/**
 * Imported for its effect, ahead of the appointment detail page: Sentry, the
 * router, the page's query, the viewer's session, the resource cards, session
 * ratings, the breadcrumb and the support card are doubles. The page reads what
 * `detailWorld` (./detail-page-modules) holds.
 */
import { vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@tanstack/react-query", async () =>
  (
    await vi.importActual<typeof import("./detail-page-modules.vt")>(
      "./detail-page-modules.vt",
    )
  ).detailQueryModule(),
);
vi.mock("../../components/appointments/detail/ResourceSnapshot", () => ({
  ResourceSnapshot: () => null,
  SessionFiles: () => null,
}));
vi.mock("../../lib/auth-client", async () =>
  (
    await vi.importActual<typeof import("./detail-page-modules.vt")>(
      "./detail-page-modules.vt",
    )
  ).detailSessionModule(),
);
vi.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("../../hooks/useSessionFeedback", async () =>
  (
    await vi.importActual<typeof import("./detail-page-modules.vt")>(
      "./detail-page-modules.vt",
    )
  ).noSessionFeedbackModule(),
);
vi.mock("../../components/support/AppointmentSupportStatusCard", () => ({
  AppointmentSupportStatusCard: () => null,
}));

export {};
