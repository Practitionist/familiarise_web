/**
 * Where the expert's timings URL leads for each kind of booking: it plans a
 * webinar or class, and for a consultation or mentorship it only points on.
 */

// The page memoizes its reads with React.cache, a server-only export.
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T,>(fn: T) => fn,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: (href: string) => {
    throw new Error(`REDIRECT ${href}`);
  },
}));
vi.mock("../../lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: async () => ({
    userId: "u-expert",
    isInspecting: false,
  }),
}));
const mockReadDetail = vi.hoisted(() => vi.fn());
vi.mock("../../lib/data/appointment-detail", () => ({
  readAppointmentDetail: (...a: unknown[]) => mockReadDetail(...a),
}));
vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock(
  "../../app/dashboard/consultant/[consultantId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient",
  () => ({ ManageTimingsClient: () => <p>timings grid</p> }),
);

import { render, screen } from "@testing-library/react";
import ManageTimingsPage from "../../app/dashboard/consultant/[consultantId]/(features)/appointments/[appointmentId]/timings/page";
import { ALREADY_SCHEDULED_COPY } from "../../lib/scheduling/allocationMessages";

const APPT = "8b2f6c1e-1d2a-4f3b-9c4d-5e6f7a8b9c0d";
const REQUEST = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
const HOUR = 3_600_000;

function session(hoursOut: number, isTentative: boolean) {
  const startsAt = new Date(Date.now() + hoursOut * HOUR);
  return {
    id: `occ-${hoursOut}`,
    appointmentId: APPT,
    startsAt,
    endsAt: new Date(startsAt.getTime() + HOUR),
    isTentative,
    completionStatus: "SCHEDULED",
    deletedAt: null,
  };
}

const expert = { id: "ca-expert", userId: "u-expert" };

/** A booking as the detail read returns it; only what the page reads. */
function detail(
  kind: "CONSULTATION" | "MENTORSHIP",
  occurrences: ReturnType<typeof session>[],
) {
  return {
    appointment: {
      id: APPT,
      appointmentType: kind,
      occurrences,
      participants: [],
      consultation:
        kind === "CONSULTATION"
          ? {
              id: REQUEST,
              status: "APPROVED",
              consultationPlan: { title: "Career chat", expertProfile: expert },
            }
          : null,
      mentorship:
        kind === "MENTORSHIP"
          ? {
              id: REQUEST,
              status: "APPROVED",
              sessionsTotal: 8,
              sessionsRefunded: 0,
              mentorshipPlan: {
                title: "Mentorship",
                totalSessions: 8,
                expertProfile: expert,
              },
            }
          : null,
      webinar: null,
      class: null,
      trial: null,
    },
  };
}

const open = (consultantId = "ca-expert") =>
  ManageTimingsPage({
    params: Promise.resolve({ consultantId, appointmentId: APPT }),
  });

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each(["CONSULTATION", "MENTORSHIP"] as const)(
  "the timings URL of a %s",
  (kind) => {
    it("points at Reschedule once a session has a confirmed time", async () => {
      mockReadDetail.mockResolvedValue(detail(kind, [session(72, false)]));
      render(await open());
      expect(screen.getByText(ALREADY_SCHEDULED_COPY)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Reschedule" })).toHaveAttribute(
        "href",
        `/dashboard/consultant/ca-expert/appointments/${APPT}/reschedule`,
      );
      expect(screen.queryByText("timings grid")).toBeNull();
    });

    it("answers Not found to an expert who does not own the plan", async () => {
      mockReadDetail.mockResolvedValue(detail(kind, [session(72, false)]));
      await expect(open("ca-other")).rejects.toThrow("NOT_FOUND");
    });

    const allocatePage = `/dashboard/consultant/ca-expert/requests/${REQUEST}/allocate?type=${
      kind === "CONSULTATION" ? "consultation" : "subscription"
    }`;

    it.each([
      ["nothing placed", []],
      ["only held times", [session(72, true)]],
      ["only sessions that are over", [session(-48, false)]],
    ])("sends a booking with %s to the allocate page", async (_, rows) => {
      mockReadDetail.mockResolvedValue(detail(kind, rows));
      await expect(open()).rejects.toThrow(`REDIRECT ${allocatePage}`);
    });
  },
);

describe("the timings URL of a class", () => {
  it("still opens the timings page while no seat is sold", async () => {
    mockReadDetail.mockResolvedValue({
      appointment: {
        id: APPT,
        appointmentType: "CLASS",
        occurrences: [session(72, false)],
        participants: [],
        consultation: null,
        mentorship: null,
        webinar: null,
        trial: null,
        class: {
          id: REQUEST,
          classPlan: {
            title: "System design cohort",
            totalSessions: 8,
            expertProfile: expert,
          },
        },
      },
    });
    render(await open());
    expect(screen.getByText("timings grid")).toBeInTheDocument();
  });
});
