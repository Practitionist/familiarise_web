import { beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { render, renderHook, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// The reschedule page memoizes its reads with React.cache, a server-only export.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T,>(fn: T) => fn,
}));

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: vi.fn() }),
  useParams: () => ({ learnerId: "ce-learner" }),
  notFound: () => {
    throw new Error("notFound");
  },
}));
let mockSession: Record<string, unknown> | null = vi.hoisted(() => null);
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: mockSession ? { user: mockSession } : null }),
}));
vi.mock("../../hooks/scheduling/useLazyJoinMeeting", () => ({
  useLazyJoinMeeting: () => vi.fn(),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../components/appointments/learner/useEventActions", () => ({
  useEventActions: () => ({ handleCancelConfirm: vi.fn(), isLoading: false }),
}));
vi.mock(
  "../../app/dashboard/expert/[expertId]/(features)/appointments/components/useExpertEventActions",
  () => ({
    useExpertEventActions: () => ({
      handleCancelConfirm: vi.fn(),
      handleRetime: vi.fn(),
      isLoading: false,
    }),
  }),
);
vi.mock(
  "../../components/appointments/learner/CancelConfirmationDialog",
  () => ({ CancelConfirmationDialog: () => null }),
);
vi.mock("../../components/appointments/RetimeDialog", () => ({
  RetimeDialog: () => null,
}));
vi.mock(
  "../../app/dashboard/organization/[orgId]/appointments/AllocateOrgBookingDialog",
  () => ({ AllocateOrgBookingDialog: () => null }),
);

const mockAccess = vi.hoisted(() => vi.fn());
const mockOwns = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: (...a: unknown[]) => mockAccess(...a),
  viewerOwnsPersonalProfile: (...a: unknown[]) => mockOwns(...a),
}));
const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-server", () => ({
  getSession: () => mockGetSession(),
}));
const mockReadDetail = vi.hoisted(() => vi.fn());
vi.mock("../../lib/data/appointment-detail", async () => ({
  ...(await vi.importActual<typeof import("../../lib/data/appointment-detail")>(
    "../../lib/data/appointment-detail",
  )),
  readAppointmentDetail: (...a: unknown[]) => mockReadDetail(...a),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    learnerProfile: {
      findUnique: async () => ({ userId: "u-learner" }),
    },
  },
}));
vi.mock("../../lib/scheduling/time-picker-subject", () => ({
  buildRescheduleSubject: () => ({
    title: "Career chat",
    typeLabel: "Consultation",
    subject: {},
    expertName: "Expert",
  }),
}));
vi.mock(
  "../../app/dashboard/learner/[learnerId]/(features)/appointments/[appointmentId]/reschedule/RescheduleClient",
  () => ({ RescheduleClient: () => <p>time picker</p> }),
);

import type { AppointmentVM } from "../../lib/appointments/view-model";
import { OPS_HINT_LABEL } from "../../components/appointments/OperatorOpsHint";
import { useLearnerAppointmentsAdapter } from "../../components/appointments/learner/LearnerAppointmentsAdapter";
import { useExpertAppointmentsAdapter } from "../../app/dashboard/expert/[expertId]/(features)/appointments/ExpertAppointmentsAdapter";
import { OrgActorDetail } from "../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/OrgActorDetail";
import LearnerReschedulePage, {
  generateMetadata as learnerRescheduleMetadata,
} from "../../app/dashboard/learner/[learnerId]/(features)/appointments/[appointmentId]/reschedule/page";

const APPT = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";
const OPS = `/dashboard/staff/appointments/${APPT}`;
const ADMIN_OPS = `/dashboard/admin/appointments/${APPT}`;

/** An approved consultation between u-learner and u-expert with one confirmed future session. */
function vm(): AppointmentVM {
  const startsAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  return {
    id: APPT,
    appointmentId: APPT,
    kind: "CONSULTATION",
    title: "Career chat",
    counterpart: { name: "Expert", image: null },
    expertProfileId: "ca-expert",
    status: "APPROVED",
    bucket: "upcoming",
    needsActionReason: null,
    nextAt: startsAt,
    occurrences: [],
    group: null,
    meta: null,
    organizationId: null,
    pendingPaymentUrl: null,
    collaborators: [],
    collaboratorRole: null,
    raw: {
      rawOccurrences: [
        {
          id: "occ-1",
          appointmentId: APPT,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000),
          isTentative: false,
          completionStatus: "SCHEDULED",
        },
      ],
      source: {
        requestedBy: { user: { id: "u-learner" } },
        consultationPlan: { expertProfile: { user: { id: "u-expert" } } },
      },
    },
  };
}

function wrapper({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      {children}
    </QueryClientProvider>
  );
}

const keys = (items: { key: string }[]) => items.map((item) => item.key);

beforeEach(() => {
  vi.clearAllMocks();
  mockSession = null;
  window.matchMedia = vi.fn().mockReturnValue({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
});

describe("learner appointments overflow", () => {
  const overflow = () =>
    renderHook(() => useLearnerAppointmentsAdapter(), {
      wrapper,
    }).result.current.overflowItems(vm());

  it("keeps Reschedule and Cancel for the learner", () => {
    mockSession = {
      id: "u-learner",
      role: "USER",
      learnerProfileId: "ce-learner",
    };
    expect(keys(overflow())).toEqual(
      expect.arrayContaining(["reschedule", "cancel"]),
    );
    expect(keys(overflow())).not.toContain("ops-hint");
  });

  it("swaps them for the Ops panel hint for STAFF inspecting the learner", () => {
    mockSession = { id: "u-staff", role: "STAFF" };
    const items = overflow();
    expect(keys(items)).not.toContain("reschedule");
    expect(keys(items)).not.toContain("cancel");
    const hint = items.find((item) => item.key === "ops-hint");
    expect(hint).toMatchObject({ label: OPS_HINT_LABEL, href: OPS });
    hint?.onClick();
    expect(mockPush).toHaveBeenCalledWith(OPS);
  });

  it("keeps them for an ADMIN who is the booking's expert", () => {
    mockSession = {
      id: "u-expert",
      role: "ADMIN",
      expertProfileId: "ca-expert",
    };
    expect(keys(overflow())).toEqual(
      expect.arrayContaining(["reschedule", "cancel"]),
    );
  });

  it("keeps them for an operator on their own dashboard", () => {
    mockSession = {
      id: "u-other",
      role: "ADMIN",
      learnerProfileId: "ce-learner",
    };
    expect(keys(overflow())).not.toContain("ops-hint");
  });
});

describe("expert appointments overflow", () => {
  const overflow = () =>
    renderHook(() => useExpertAppointmentsAdapter("ca-expert"), {
      wrapper,
    }).result.current.overflowItems(vm());

  it("keeps Reschedule and Cancel for the expert", () => {
    mockSession = {
      id: "u-expert",
      role: "USER",
      expertProfileId: "ca-expert",
    };
    expect(keys(overflow())).toEqual(
      expect.arrayContaining(["reschedule", "cancel"]),
    );
    expect(keys(overflow())).not.toContain("ops-hint");
  });

  it("swaps them for the Ops panel hint for an ADMIN inspecting the expert", () => {
    mockSession = { id: "u-admin", role: "ADMIN" };
    const items = overflow();
    expect(keys(items)).not.toContain("reschedule");
    expect(keys(items)).not.toContain("cancel");
    expect(items.find((item) => item.key === "ops-hint")).toMatchObject({
      label: OPS_HINT_LABEL,
      href: ADMIN_OPS,
    });
  });

  it("keeps them for STAFF who booked the session as the learner", () => {
    mockSession = { id: "u-learner", role: "STAFF" };
    expect(keys(overflow())).toEqual(
      expect.arrayContaining(["reschedule", "cancel"]),
    );
  });
});

describe("OrgActorDetail", () => {
  const props = {
    orgId: "org-1",
    orgName: "Acme",
    appointmentId: APPT,
    meta: {
      title: "Career chat",
      kind: "CONSULTATION" as const,
      status: "APPROVED" as const,
      expertName: "Expert",
      learnerName: "Learner",
      learnerUserId: "u-learner",
      expertProfileId: "cp-1",
      sessionMinutes: 60,
      sessions: [],
    },
    canCancel: true,
    reschedule: {
      sessions: [{ id: "s-1", startsAt: new Date("2030-01-07T10:00:00.000Z") }],
      blockedBecause: null,
    },
    isMentorship: false,
  };

  it("offers the org's Reschedule and Cancel to an org operator", () => {
    render(<OrgActorDetail {...props} />, { wrapper });
    expect(
      screen.getByRole("button", { name: "Ask to move it" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Cancel it" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Ops panel" })).toBeNull();
  });

  it("says only the expert can set the time once they have left", () => {
    render(<OrgActorDetail {...props} expertLeft />, { wrapper });
    expect(
      screen.getByText(
        /Expert has left Acme, so only they\s+can set the time\./,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set a time" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Cancel it" }),
    ).toBeInTheDocument();
  });

  it("shows a platform operator the Ops panel link instead", () => {
    render(<OrgActorDetail {...props} opsHref={OPS} />, { wrapper });
    expect(screen.queryByRole("button", { name: "Ask to move it" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel it" })).toBeNull();
    expect(screen.queryByText(/Acting for Acme/)).toBeNull();
    expect(screen.getByRole("link", { name: "Ops panel" })).toHaveAttribute(
      "href",
      OPS,
    );
  });
});

describe("learner reschedule page", () => {
  const detail = {
    appointment: {
      appointmentType: "CONSULTATION",
      participants: [],
      consultation: {
        requestedBy: { id: "ce-learner", userId: "u-learner" },
        consultationPlan: { expertProfile: { userId: "u-expert" } },
      },
    },
  };

  async function renderPage() {
    mockReadDetail.mockResolvedValue(detail);
    render(
      await LearnerReschedulePage({
        params: Promise.resolve({
          learnerId: "ce-learner",
          appointmentId: APPT,
        }),
        searchParams: Promise.resolve({}),
      }),
    );
  }

  it("draws the picker for the learner", async () => {
    mockAccess.mockResolvedValue({ userId: "u-learner", isInspecting: false });
    await renderPage();
    expect(screen.getByText("time picker")).toBeInTheDocument();
  });

  it("points STAFF who is not a party at the Ops panel", async () => {
    mockAccess.mockResolvedValue({ userId: "u-staff", isInspecting: true });
    mockGetSession.mockResolvedValue({
      user: { id: "u-staff", role: "STAFF" },
    });
    await renderPage();
    expect(screen.queryByText("time picker")).toBeNull();
    expect(screen.getByRole("link", { name: "Ops panel" })).toHaveAttribute(
      "href",
      OPS,
    );
  });

  it("draws the picker for an ADMIN who is the expert", async () => {
    mockAccess.mockResolvedValue({ userId: "u-expert", isInspecting: true });
    mockGetSession.mockResolvedValue({
      user: { id: "u-expert", role: "ADMIN" },
    });
    await renderPage();
    expect(screen.getByText("time picker")).toBeInTheDocument();
  });
});

describe("reschedule page metadata", () => {
  it("names nothing to a viewer who does not own the profile in the URL", async () => {
    mockOwns.mockResolvedValue(false);
    mockReadDetail.mockClear();
    const meta = await learnerRescheduleMetadata({
      params: Promise.resolve({ learnerId: "ce-1", appointmentId: "a-1" }),
      searchParams: Promise.resolve({}),
    });
    expect(meta).toEqual({ title: "Reschedule — Familiarise" });
    expect(mockReadDetail).not.toHaveBeenCalled();
  });
});
