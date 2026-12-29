/**
 * @vitest-environment jsdom
 *
 * An expert who has left an organisation keeps the booking page of the webinar
 * or class it still names them on, with a line saying so: the real page, its
 * client and the notice. Who has left is pinned in left-organisation.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";

const world = vi.hoisted(() => ({
  viewer: "u-host",
  manages: false,
  left: "LearnPro" as string | null,
  endsAt: new Date(Date.now() + 86_400_000),
}));
const leftReads = vi.hoisted(() => vi.fn());

vi.mock("@/lib/enterprise/membership-guards", () => ({
  managesGroupPlanAsNamedExpert: async () => world.manages,
}));
vi.mock("@/lib/booking/org-actor", () => ({
  organisationLeftByNamedExpert: async (
    _db: unknown,
    _booking: unknown,
    userId: string,
  ) => {
    leftReads(userId);
    return world.left;
  },
}));
const party = (id: string) => ({ id: `cp-${id}`, userId: `u-${id}` });
vi.mock("@/lib/data/appointment-detail", () => ({
  readAppointmentDetail: async () => ({
    appointment: {
      webinar: {
        webinarPlan: {
          organizationId: "org-1",
          expertProfile: party("host"),
          collaborators: [{ expertProfile: party("cohost") }],
        },
      },
      class: null,
    },
  }),
  scopeAppointmentDetail: (detail: unknown) => detail,
  viewerMayWithdrawReschedule: async () => false,
}));
vi.mock("@/lib/auth/personal-dashboard-access", () => ({
  requirePersonalProfileAccess: async () => ({
    userId: world.viewer,
    isInspecting: false,
  }),
}));
vi.mock("@/lib/auth-server", () => ({ getSession: async () => null }));
vi.mock("@/lib/time/viewer-zone-server", () => ({
  getViewerZone: async () => ({ zone: "Asia/Kolkata" }),
}));
vi.mock("@/lib/time/zoned-format", () => ({
  SwitchableZoneProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock(
  "@/app/dashboard/expert/[expertId]/(features)/appointments/ExpertAppointmentsAdapter",
  () => ({ useExpertAppointmentsAdapter: () => ({}) }),
);
vi.mock("@/components/appointments/detail/AppointmentDetailClient", () => ({
  AppointmentDetailClient: ({
    renderNotices,
  }: {
    renderNotices?: (vm: unknown) => ReactNode;
  }) => (
    <main>
      {renderNotices?.({
        kind: "WEBINAR",
        status: "SCHEDULED",
        occurrences: [
          {
            startsAt: new Date(world.endsAt.getTime() - 3_600_000),
            endsAt: world.endsAt,
            completionStatus: "SCHEDULED",
          },
        ],
      })}
    </main>
  ),
}));

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Page from "@/app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/page";

async function open(expertId = "cp-host") {
  const page = await Page({
    params: Promise.resolve({ expertId, appointmentId: "appt-1" }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      {page}
    </QueryClientProvider>,
  );
  return screen.getByRole("main").textContent;
}

beforeEach(() => {
  leftReads.mockClear();
  Object.assign(world, {
    viewer: "u-host",
    manages: false,
    left: "LearnPro",
    endsAt: new Date(Date.now() + 86_400_000),
  });
});

describe("a booking of an organisation the expert has left", () => {
  it("says so, and whom to ask while the session is still ahead", async () => {
    expect(await open()).toBe(
      "You have left LearnPro. Ask them to name someone else for this session.",
    );
    expect(leftReads).toHaveBeenCalledExactlyOnceWith("u-host");
  });

  it("asks for nobody once the session is over", async () => {
    world.endsAt = new Date(Date.now() - 86_400_000);
    expect(await open()).toBe("You have left LearnPro.");
  });

  it("says nothing to anyone who has left nothing", async () => {
    world.left = null;
    expect(await open("cp-cohost")).toBe("");
  });

  it("makes no second read for the expert who manages the plan", async () => {
    world.manages = true;
    expect(await open()).toBe("");
    expect(leftReads).not.toHaveBeenCalled();
  });
});
