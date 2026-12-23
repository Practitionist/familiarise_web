/**
 * Imported for its effect, ahead of the expert's appointments adapter: its
 * router, session, join, event actions, toast and dialogs are doubles. The
 * exports say who is signed in and build the booking rows a suite hands it.
 */
import { vi } from "vitest";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  AppointmentVM,
  OccurrenceLike,
} from "../../lib/appointments/view-model";
import type { TAppointment } from "../../types/appointment";

/** The expert profile every row here belongs to, and the dashboard the adapter runs on. */
const EXPERT_PROFILE = vi.hoisted(() => "ca-expert");
export { EXPERT_PROFILE };
/** The booking every row here is. */
export const BOOKING = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";
/** The plan's own expert, signed in on their own dashboard. */
const EXPERT_SESSION: Record<string, unknown> = vi.hoisted(() => ({
  id: "u-expert",
  role: "USER",
  expertProfileId: EXPERT_PROFILE,
}));
export { EXPERT_SESSION };

const HOUR = 3_600_000;

const mockWorld = vi.hoisted(() => ({
  session: EXPERT_SESSION,
  push: vi.fn(),
}));
/** Who the doubles answer for and where the router was sent; a suite reassigns `session`. */
export const expertWorld = mockWorld;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockWorld.push, refresh: vi.fn() }),
  useParams: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: mockWorld.session } }),
}));
vi.mock("../../hooks/scheduling/useLazyJoinMeeting", async () =>
  (
    await vi.importActual<typeof import("./learner-adapter-mocks.vt")>(
      "./learner-adapter-mocks.vt",
    )
  ).lazyJoinModule(),
);
vi.mock(
  "../../app/dashboard/consultant/[consultantId]/(features)/appointments/components/useConsultantEventActions",
  () => ({
    useConsultantEventActions: () => ({
      handleCancelConfirm: vi.fn(),
      handleRetime: vi.fn(),
      isLoading: false,
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock(
  "../../components/appointments/consultee/CancelConfirmationDialog",
  () => ({ CancelConfirmationDialog: () => null }),
);
vi.mock("../../components/appointments/consultee/useEventActions", async () =>
  (
    await vi.importActual<typeof import("./learner-adapter-mocks.vt")>(
      "./learner-adapter-mocks.vt",
    )
  ).noEventActionsModule(),
);
vi.mock("../../components/appointments/RetimeDialog", () => ({
  RetimeDialog: () => null,
}));

/** One session of {@link BOOKING}, `hoursOut` from now and an hour long. */
export function sessionRow(
  hoursOut: number,
  completionStatus: string,
  isTentative = false,
): OccurrenceLike {
  const startsAt = new Date(Date.now() + hoursOut * HOUR);
  return {
    id: `occ-${hoursOut}-${completionStatus}`,
    appointmentId: BOOKING,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative,
    completionStatus,
  };
}

/**
 * A booking row as either mapper hands it over: approved, filed under
 * Upcoming, with `rows` as its upcoming sessions and `appointment` as the
 * stored row's own columns.
 */
export function bookingRow(
  kind: AppointmentVM["kind"],
  rows: OccurrenceLike[],
  overrides: Partial<AppointmentVM> = {},
  appointment: Record<string, unknown> = {},
): AppointmentVM {
  return {
    id: `appointment-${BOOKING}`,
    appointmentId: BOOKING,
    kind,
    title: "Career chat",
    counterpart: { name: "Priya", image: null },
    expertProfileId: EXPERT_PROFILE,
    status: "APPROVED",
    bucket: "upcoming",
    needsActionReason: null,
    nextAt: null,
    occurrences: [],
    group: null,
    meta: null,
    organizationId: null,
    pendingPaymentUrl: null,
    collaborators: [],
    collaboratorRole: null,
    raw: {
      appointment: {
        id: BOOKING,
        occurrences: rows,
        ...appointment,
      } as unknown as TAppointment,
      rawOccurrences: rows,
    },
    ...overrides,
  };
}

/** The query client the adapter's hooks expect around them. */
export function QueryWrapper({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}
