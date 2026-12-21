/**
 * Imported for its effect, ahead of the appointment detail page: the router,
 * the page's query, the viewer's session, session ratings, the breadcrumb, the
 * support card, Sentry and the resource cards are doubles. The page reads what
 * `detailWorld` (./detail-page-modules) holds.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@tanstack/react-query", () =>
  jest.requireActual("./detail-page-modules").detailQueryModule(),
);
jest.mock("../../lib/auth-client", () =>
  jest.requireActual("./detail-page-modules").detailSessionModule(),
);
jest.mock("../../hooks/useSessionFeedback", () =>
  jest.requireActual("./detail-page-modules").noSessionFeedbackModule(),
);
jest.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
jest.mock("../../components/support/AppointmentSupportStatusCard", () => ({
  AppointmentSupportStatusCard: () => null,
}));
jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../../components/appointments/detail/ResourceSnapshot", () => ({
  ResourceSnapshot: () => null,
  SessionFiles: () => null,
}));

export {};
