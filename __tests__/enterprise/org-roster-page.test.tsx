/** The host organisation's roster page: which address opens it, for whom, and where Remove is offered. */
import { beforeEach, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { OrgRole } from "@prisma/client";

import { hasAnyOrgPermission } from "@/lib/auth/org-permissions";
import type { EventRosterProps } from "@/components/events/EventRoster";

const world = vi.hoisted(() => ({
  role: "MANAGER",
  platformRole: "USER",
  hostOrgId: "org-1",
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: async (
    _orgId: string,
    opts: { permission: Parameters<typeof hasAnyOrgPermission>[1] },
  ) => {
    const member = { role: world.role as OrgRole };
    return hasAnyOrgPermission(member, opts.permission)
      ? { member, session: { user: { id: "u-1", role: world.platformRole } } }
      : { error: {} };
  },
}));
vi.mock("@/lib/prisma", () => {
  const count = async ({
    where,
  }: {
    where: Record<string, { organizationId: string }>;
  }) =>
    (where.webinarPlan ?? where.classPlan).organizationId === world.hostOrgId
      ? 1
      : 0;
  return {
    __esModule: true,
    default: { webinar: { count }, class: { count } },
  };
});
vi.mock("@/components/events/EventRoster", () => ({ EventRoster: () => null }));

import OrgEventRosterPage from "@/app/dashboard/organization/[orgId]/appointments/participants/[eventType]/[eventId]/page";

const EVENT = "3c9d1f2a-5b6c-4d7e-8f90-a1b2c3d4e5f6";
const open = async (eventType = "webinars", eventId = EVENT) =>
  (
    (await OrgEventRosterPage({
      params: Promise.resolve({ orgId: "org-1", eventType, eventId }),
    })) as ReactElement<EventRosterProps>
  ).props;

beforeEach(() => {
  Object.assign(world, {
    role: "MANAGER",
    platformRole: "USER",
    hostOrgId: "org-1",
  });
});

it.each([
  ["webinars", "webinar"],
  ["classes", "class"],
])("opens on /%s for a manager, who may remove", async (segment, kind) => {
  expect(await open(segment)).toMatchObject({
    kind,
    eventId: EVENT,
    organisation: { canRemove: true },
    back: { href: "/dashboard/organization/org-1/catalog" },
  });
});

it("support reads it and is offered no removal; neither is a platform admin", async () => {
  world.role = "SUPPORT";
  expect(await open()).toMatchObject({
    organisation: { canRemove: false },
    back: { href: "/dashboard/organization/org-1/appointments?tab=everyone" },
  });
  Object.assign(world, { role: "OWNER", platformRole: "ADMIN" });
  expect((await open()).organisation?.canRemove).toBe(false);
});

it("is not found for an event another organisation hosts, a role that may not read it, and an address that names no event", async () => {
  await expect(open("consultations")).rejects.toThrow("NOT_FOUND");
  await expect(open("webinars", "junk")).rejects.toThrow("NOT_FOUND");
  for (const role of ["MEMBER", "BILLING_ADMIN"]) {
    world.role = role;
    await expect(open()).rejects.toThrow("NOT_FOUND");
  }
  Object.assign(world, { role: "OWNER", hostOrgId: "another-org" });
  await expect(open()).rejects.toThrow("NOT_FOUND");
  await expect(open("classes")).rejects.toThrow("NOT_FOUND");
});
