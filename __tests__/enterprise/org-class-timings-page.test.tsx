/**
 * The page where the organisation that owns a class sets its times: only its
 * operators open it, only for its own class, and only until a learner buys.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const world = vi.hoisted(() => ({
  error: null as object | null,
  role: "MANAGER",
  organizationId: "org-1",
  appointmentId: null as string | null,
  liveSeats: 0,
  asked: [] as string[],
  client: null as Record<string, unknown> | null,
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: (href: string) => {
    throw new Error(`REDIRECT ${href}`);
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: async () =>
    world.error
      ? { error: world.error }
      : { member: { role: world.role }, org: { name: "LearnPro" } },
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    class: {
      findFirst: async ({
        where,
      }: {
        where: { id: string; classPlan: { organizationId: string } };
      }) =>
        where.classPlan.organizationId === world.organizationId
          ? {
              id: where.id,
              appointment: world.appointmentId && { id: world.appointmentId },
            }
          : null,
    },
  },
}));
vi.mock("@/lib/data/manage-timings-target", () => ({
  UNSCHEDULED_CLASS_PREFIX: "unscheduled-class-",
  readManageTimingsTarget: async (id: string) => {
    world.asked.push(id);
    return {
      door: "timings",
      planOwnerIds: ["ep-1"],
      liveSeats: world.liveSeats,
      appointment: {
        appointmentType: "CLASS",
        slots: [],
        class: {
          id: CLASS_ID,
          schedulingTimezone: "Asia/Kolkata",
          classPlan: {
            title: "Spanish B1",
            expertProfileId: "ep-1",
            totalSessions: 8,
            sessionsPerWeek: 2,
            sessionDurationInHours: 1,
            durationInMonths: 1,
          },
        },
      },
    };
  },
}));
vi.mock(
  "@/app/dashboard/expert/[expertId]/(features)/appointments/[appointmentId]/timings/ManageTimingsClient",
  () => ({
    ManageTimingsClient: (props: Record<string, unknown>) => {
      world.client = props;
      return <p>set the times</p>;
    },
  }),
);

import OrgClassTimingsPage from "@/app/dashboard/organization/[orgId]/catalog/class/[classId]/timings/page";

const CLASS_ID = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
const open = async (from?: string) =>
  render(
    await OrgClassTimingsPage({
      params: Promise.resolve({ orgId: "org-1", classId: CLASS_ID }),
      searchParams: Promise.resolve({ from }),
    }),
  );

beforeEach(() => {
  Object.assign(world, {
    error: null,
    role: "MANAGER",
    organizationId: "org-1",
    appointmentId: null,
    liveSeats: 0,
    asked: [],
    client: null,
  });
});

it("opens a class with no session yet, for the expert's calendar and hours only", async () => {
  await open("editor");
  expect(screen.getByText("set the times")).toBeInTheDocument();
  expect(world.asked).toEqual([`unscheduled-class-${CLASS_ID}`]);
  expect(world.client).toMatchObject({
    actsForHost: true,
    backHref: "/dashboard/organization/org-1/catalog",
    laterHref: "/dashboard/organization/org-1/catalog",
    subject: { eventId: CLASS_ID, expertProfileId: "ep-1", totalSessions: 8 },
  });
});

it("reads a part-scheduled class through its booking, so its sessions are kept", async () => {
  world.appointmentId = "apt-9";
  await open();
  expect(world.asked).toEqual(["apt-9"]);
  expect(world.client?.laterHref).toBeUndefined();
});

it("sends a sold class to its booking page, where Move is", async () => {
  world.appointmentId = "apt-9";
  world.liveSeats = 2;
  await open();
  expect(screen.queryByText("set the times")).toBeNull();
  expect(screen.getByRole("link", { name: "Open the event" })).toHaveAttribute(
    "href",
    "/dashboard/organization/org-1/appointments/apt-9",
  );
});

it.each([
  ["another organisation's class", { organizationId: "org-2" }],
  ["a member who may not manage the catalog", { role: "SUPPORT" }],
  ["someone outside the organisation", { error: {} }],
])("is not found for %s", async (_label, edit) => {
  Object.assign(world, edit);
  await expect(open()).rejects.toThrow("NOT_FOUND");
});
