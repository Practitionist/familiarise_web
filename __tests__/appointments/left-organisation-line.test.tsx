/**
 * @vitest-environment jsdom
 *
 * An expert who has left an organisation keeps the booking page of the webinar
 * or class it still names them on, with a line saying so: the real page, its
 * client and the notice, over one membership row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";

import { matchesWhere, type Where } from "../fixtures/mem-db";

const world = vi.hoisted(() => ({
  viewer: "u-host",
  membership: "REMOVED",
  organizationId: "org-1" as string | null,
  endsAt: new Date(Date.now() + 86_400_000),
}));
const membershipReads = vi.hoisted(() => vi.fn());

vi.mock("@/lib/prisma", () => {
  const rows = () => [
    {
      organizationId: "org-1",
      expertProfileId: "cp-host",
      status: world.membership,
      persona: "EXPERT",
      organization: { name: "LearnPro" },
    },
  ];
  const find = ({ where }: { where: Where }) => {
    membershipReads();
    return rows().filter((row) => matchesWhere(row, where));
  };
  return {
    __esModule: true,
    default: {
      orgMembership: {
        count: async (q: { where: Where }) => find(q).length,
        findFirst: async (q: { where: Where }) => find(q)[0] ?? null,
      },
    },
  };
});
const party = (id: string) => ({ id: `cp-${id}`, userId: `u-${id}` });
vi.mock("@/lib/data/appointment-detail", () => ({
  readAppointmentDetail: async () => ({
    appointment: {
      webinar: {
        webinarPlan: {
          organizationId: world.organizationId,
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
  membershipReads.mockClear();
  Object.assign(world, {
    viewer: "u-host",
    membership: "REMOVED",
    organizationId: "org-1",
    endsAt: new Date(Date.now() + 86_400_000),
  });
});

describe("a booking of an organisation the expert has left", () => {
  it("says so, and whom to ask while the session is still ahead", async () => {
    expect(await open()).toBe(
      "You have left LearnPro. Ask them to name someone else for this session.",
    );
  });

  it("asks for nobody once the session is over", async () => {
    world.endsAt = new Date(Date.now() - 86_400_000);
    expect(await open()).toBe("You have left LearnPro.");
  });

  it.each(["ACTIVE", "SUSPENDED"])(
    "says nothing to an expert whose membership is %s",
    async (membership) => {
      world.membership = membership;
      expect(await open()).toBe("");
    },
  );

  it("says nothing to a co-host, or on a personal plan, and reads no membership for them", async () => {
    world.viewer = "u-cohost";
    expect(await open("cp-cohost")).toBe("");
    cleanup();
    Object.assign(world, { viewer: "u-host", organizationId: null });
    expect(await open()).toBe("");
    expect(membershipReads).not.toHaveBeenCalled();
  });
});
