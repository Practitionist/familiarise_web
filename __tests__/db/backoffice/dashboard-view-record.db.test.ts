/**
 * An operator opens someone's dashboard only on their own audit row for that person and that kind
 * of dashboard, from the last hour, on real Postgres: the row is the one the reason box's door
 * writes, and the guard reads it with the owner in one statement.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { POST } from "../../../app/api/admin/users/[userId]/view-dashboard/route";
import { requirePersonalProfileAccess } from "../../../lib/auth/personal-dashboard-access";
import {
  DASHBOARD_VIEW_WINDOW_MS,
  type DashboardKind,
} from "../../../lib/dashboard/dashboard-view";
import { newId } from "../../../lib/ids/new-id";
import prisma from "../../../lib/prisma";
import { seedDualRole } from "../booking/harness";
import { post, signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
let mockAskedFor: string | null = vi.hoisted(() => null);
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers(mockAskedFor ? { "x-pathname": mockAskedFor } : {}),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT FOUND");
  },
}));

type Person = { userId: string } & Record<DashboardKind, string>;

async function seedBothSides(): Promise<Person> {
  const { userId, expertProfileId, learnerProfileId } = await seedDualRole();
  return { userId, expert: expertProfileId, learner: learnerProfileId };
}

const giveReason = (person: Person, facet: DashboardKind, returnTo?: string) =>
  POST(post({ facet, returnTo }), {
    params: Promise.resolve({ userId: person.userId }),
  });

/** "in" when the guard lets the viewer read the dashboard, else where it sends them. */
const open = (person: Person, kind: DashboardKind) =>
  requirePersonalProfileAccess(kind, person[kind]).then(
    (access) => (access.isInspecting ? "in" : "owner"),
    (error: Error) => error.message,
  );

const reasonBox = (person: Person, kind: DashboardKind, tree = "staff") =>
  `REDIRECT /dashboard/${tree}/users/${person.userId}?viewDashboard=${kind}`;

let person: Person;
let operatorId: string;
beforeEach(async () => {
  mockAskedFor = null;
  person = await seedBothSides();
  operatorId = await signInAs("STAFF");
});

describe("opening someone's dashboard as an operator", () => {
  it("asks for a reason first, and the recorded one opens that kind alone", async () => {
    expect(await open(person, "expert")).toBe(reasonBox(person, "expert"));

    expect((await giveReason(person, "expert")).status).toBe(200);

    expect(await open(person, "expert")).toBe("in");
    expect(await open(person, "learner")).toBe(reasonBox(person, "learner"));
  });

  it("does not take a reason given for someone else, or by another operator", async () => {
    const other = await seedBothSides();
    await giveReason(other, "learner");
    expect(await open(person, "learner")).toBe(reasonBox(person, "learner"));

    await signInAs("ADMIN");
    expect(await open(other, "learner")).toBe(
      reasonBox(other, "learner", "admin"),
    );
  });

  it("asks again once the row is an hour old, and takes no other action for one", async () => {
    const row = {
      actorUserId: operatorId,
      actorRole: "STAFF",
      surface: "users.read",
      targetKind: "User",
      targetId: person.userId,
      reason: "Checking a reported booking",
      after: { facet: "learner", profileId: person.learner },
    };
    const at = (ageMs: number) => new Date(Date.now() - ageMs);
    await prisma.opsActionLog.createMany({
      data: [
        {
          ...row,
          id: newId(),
          action: "user.view-dashboard",
          createdAt: at(DASHBOARD_VIEW_WINDOW_MS + 1_000),
        },
        { ...row, id: newId(), action: "user.profile.update" },
      ],
    });
    expect(await open(person, "learner")).toBe(reasonBox(person, "learner"));

    await prisma.opsActionLog.create({
      data: {
        ...row,
        id: newId(),
        action: "user.view-dashboard",
        createdAt: at(DASHBOARD_VIEW_WINDOW_MS - 60_000),
      },
    });
    expect(await open(person, "learner")).toBe("in");
  });

  it("brings the operator back to the page they asked for, and nowhere else", async () => {
    mockAskedFor = `/dashboard/learner/${person.learner}/payments?tab=credits`;
    const sentTo = await open(person, "learner");
    expect(sentTo).toBe(
      `${reasonBox(person, "learner")}&returnTo=${encodeURIComponent(mockAskedFor)}`,
    );

    const back = await giveReason(person, "learner", mockAskedFor);
    expect(await back.json()).toMatchObject({ href: mockAskedFor });

    const other = await seedBothSides();
    for (const elsewhere of [
      "https://evil.test/x",
      `//evil.test/dashboard/learner/${person.learner}/home`,
      `/dashboard/learner/${other.learner}/home`,
      `/dashboard/learner/${person.learner}/../${other.learner}/home`,
      `/dashboard/expert/${person.expert}/home`,
      "/dashboard/admin/home",
    ]) {
      const res = await giveReason(person, "learner", elsewhere);
      expect(await res.json()).toMatchObject({
        href: `/dashboard/learner/${person.learner}/home`,
      });
    }
  });

  it("lets the operator in when the address wrote the id in capitals", async () => {
    const shouted = { ...person, userId: person.userId.toUpperCase() };
    expect((await giveReason(shouted, "expert")).status).toBe(200);
    expect(await open(person, "expert")).toBe("in");
  });

  it("opens the dashboard's home when the page asked for has too long an address", async () => {
    mockAskedFor = `/dashboard/learner/${person.learner}/payments?note=${"x".repeat(2000)}`;
    expect(await open(person, "learner")).toBe(reasonBox(person, "learner"));
  });

  it("answers not found for a profile that does not exist", async () => {
    await expect(
      requirePersonalProfileAccess("expert", newId()),
    ).rejects.toThrow("NOT FOUND");
    await expect(
      requirePersonalProfileAccess("expert", "not-an-id"),
    ).rejects.toThrow("NOT FOUND");
  });

  it("leaves an owner alone", async () => {
    signedIn.current = {
      id: person.userId,
      role: "USER",
      expertProfileId: person.expert,
    };
    expect(await open(person, "expert")).toBe("owner");
    expect(await open(person, "learner")).toBe("REDIRECT /dashboard");
  });
});
