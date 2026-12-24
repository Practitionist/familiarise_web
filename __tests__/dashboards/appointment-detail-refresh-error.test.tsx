/**
 * @vitest-environment node
 */

/**
 * A failed refresh keeps the last loaded booking on screen with an inline
 * notice; only an access answer (401/403/404) or no data at all replaces the
 * page with the full "Couldn't load" screen.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[0] === "appointment-detail"
      ? { refetch: vi.fn(), ...currentQuery }
      : { data: [], isLoading: false, error: null, refetch: vi.fn() },
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: { id: "u-rachel", name: "Rachel", organizationMemberships: [] },
    },
  }),
}));
vi.mock("../../hooks/useSessionFeedback", () => ({
  useSessionFeedback: () => ({
    ratings: {},
    rateable: new Set<string>(),
    isError: false,
    retry: vi.fn(),
  }),
}));
vi.mock("../../components/dashboard/breadcrumb-override", () => ({
  useSetBreadcrumbLabel: () => undefined,
}));
vi.mock("../../components/support/AppointmentSupportStatusCard", () => ({
  AppointmentSupportStatusCard: () => null,
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../components/appointments/detail/ResourceSnapshot", () => ({
  ResourceSnapshot: () => null,
  SessionFiles: () => null,
}));

import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppointmentDetailClient } from "@/components/appointments/detail/AppointmentDetailClient";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { TAppointmentDetail } from "@/lib/data/appointment-detail";
import { SupportRequestError } from "@/lib/support/error-copy";

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
let currentQuery: Record<string, unknown> = vi.hoisted(() => ({}));

const user = (id: string, name: string) => ({ id, name, image: null });

/** A confirmed consultation, Rachel with Ethan, two days out. */
const detail = {
  appointment: {
    id: "appt-1",
    appointmentType: "CONSULTATION",
    organizationId: null,
    organization: null,
    deletedAt: null,
    mentorship: null,
    webinar: null,
    class: null,
    trial: null,
    consultation: {
      id: "c-1",
      status: "APPROVED",
      requestedAt: new Date(NOW - DAY),
      bookingSource: "DIRECT_CHECKOUT",
      pendingPaymentUrl: null,
      consultationPlan: {
        id: "plan-c",
        title: "Career strategy",
        pricePaise: 150_000,
        priceCurrency: "INR",
        expertProfile: {
          id: "cp-1",
          userId: "u-ethan",
          user: user("u-ethan", "Ethan"),
        },
      },
      requestedBy: {
        id: "ce-1",
        userId: "u-rachel",
        user: user("u-rachel", "Rachel Anderson"),
      },
    },
    payments: [],
    rescheduleRequests: [],
    occurrences: [
      {
        id: "occ-1",
        appointmentId: "appt-1",
        startsAt: new Date(NOW + 2 * DAY),
        endsAt: new Date(NOW + 2 * DAY + 3_600_000),
        isTentative: false,
        completionStatus: "SCHEDULED",
        deletedAt: null,
        meeting: null,
      },
    ],
    participants: [],
    statusHistory: [],
  },
} as unknown as TAppointmentDetail;

const adapter: AppointmentActionAdapter = {
  role: "consultee",
  detailHref: () => null,
  primaryAction: () => ({ kind: "view", label: "View" }),
  overflowItems: () => [],
  renderDialogs: () => null,
};

function render(query: Record<string, unknown>) {
  currentQuery = { isLoading: false, isFetching: false, ...query };
  return renderToStaticMarkup(
    <AppointmentDetailClient
      appointmentId="appt-1"
      role="consultee"
      adapter={adapter}
      backHref="/back"
      resourceHrefs={{ documents: "/d", recordings: "/r" }}
      supportRequestsBase="/support/requests"
      operatorView={false}
    />,
  );
}

const failure = (status: number) =>
  new SupportRequestError("Something went wrong.", status, undefined);

describe("appointment detail · a refresh that fails", () => {
  it("keeps the cached booking and shows the inline notice on a server error", () => {
    const html = render({
      data: detail,
      error: failure(500),
      isError: true,
      isRefetchError: true,
    });
    expect(html).toContain("Career strategy");
    expect(html).toContain(
      "Couldn&#x27;t refresh this appointment; showing what was last loaded.",
    );
    expect(html).not.toContain("Couldn&#x27;t load this appointment");
  });

  it.each([401, 403, 404])(
    "replaces the page with the full screen on an access answer (%i)",
    (status) => {
      const html = render({
        data: detail,
        error: failure(status),
        isError: true,
        isRefetchError: true,
      });
      expect(html).toContain("Couldn&#x27;t load this appointment");
      expect(html).not.toContain("Career strategy");
    },
  );

  it("shows the full screen when nothing was ever loaded", () => {
    const html = render({
      data: undefined,
      error: failure(500),
      isError: true,
      isRefetchError: false,
    });
    expect(html).toContain("Couldn&#x27;t load this appointment");
  });
});
