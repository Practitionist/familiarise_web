/**
 * Banning or suspending an admin from a report, on real Postgres with the real role gate: never oneself, and two
 * admins acting on each other at the same moment, from reports or from the Team page, always leave one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

import prisma from "../../../lib/prisma";
import { raceBehindLock, seedUser, settledValues } from "../seed";
import { post, signInAs } from "../harness-operator";
import { signedIn } from "../harness-signed-in";

vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);
vi.mock("../../../lib/maintenance-cron", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/maintenance-cron")>(
    "../../../lib/maintenance-cron",
  )),
  readMaintenancePhase: async () => "OFF",
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
// No email is rendered or chat account closed here; the ban is the subject.
vi.mock("../../../lib/email/render", () => ({
  renderEmail: async () => ({ html: "<p>notice</p>", text: "notice" }),
}));

import { PATCH as teamMember } from "../../../app/api/admin/team/members/[userId]/route";
import { POST as decideReport } from "../../../app/api/staff/moderation/reports/[reportId]/action/route";

type Ban = "USER_BANNED" | "USER_SUSPENDED";

const answerOf = async (response: Promise<Response>) => {
  const res = await response;
  return {
    status: res.status,
    code: ((await res.json()) as { code?: string }).code,
  };
};
const DONE = { status: 200, code: undefined };

async function reportAbout(targetUserId: string) {
  const { id } = await prisma.moderationReport.create({
    data: {
      type: "PROFILE",
      reason: "HARASSMENT",
      reportedById: (await seedUser()).userId,
      targetUserId,
    },
  });
  return id;
}
const ban = (reportId: string, actionType: Ban = "USER_BANNED") =>
  answerOf(
    decideReport(post({ actionType, suspensionDays: 7, confirm: "CANCEL" }), {
      params: Promise.resolve({ reportId }),
    }),
  );
const demote = (userId: string) =>
  answerOf(
    teamMember(post({ action: "change-role", role: "STAFF" }), {
      params: Promise.resolve({ userId }),
    }),
  );
const personOf = (id: string) =>
  prisma.user.findUniqueOrThrow({
    where: { id },
    select: { role: true, banned: true },
  });
const reportState = (id: string) =>
  prisma.moderationReport.findUniqueOrThrow({
    where: { id },
    select: { status: true, _count: { select: { actions: true } } },
  });
const UNDECIDED = { status: "PENDING", _count: { actions: 0 } };
const as = (id: string) => {
  signedIn.current = { id, role: "ADMIN" };
};

let admin: string;
beforeEach(async () => {
  admin = await signInAs("ADMIN");
});

describe("from a report", () => {
  it.each<Ban>(["USER_BANNED", "USER_SUSPENDED"])(
    "%s of oneself is refused, and the report still waits",
    async (action) => {
      const report = await reportAbout(admin);
      expect(await ban(report, action)).toEqual({
        status: 409,
        code: "SELF_BAN_FORBIDDEN",
      });
      expect(await personOf(admin)).toEqual({ role: "ADMIN", banned: false });
      expect(await reportState(report)).toEqual(UNDECIDED);
    },
  );

  it("still bans anyone else, another admin included", async () => {
    for (const role of ["USER", "ADMIN"] as const) {
      const { userId } = await seedUser(role);
      const report = await reportAbout(userId);
      expect(await ban(report)).toEqual(DONE);
      expect((await personOf(userId)).banned).toBe(true);
      expect((await reportState(report)).status).toBe("ACTION_TAKEN");
    }
  });
});

describe("two admins acting on each other at the same moment", () => {
  /** Both start while their rows are held, so each has read the team before either changes it. */
  async function race(
    acts: ((other: string) => Promise<{ status: number; code?: string }>)[],
    pair: string[],
  ) {
    const { fulfilled, rejected } = settledValues(
      await raceBehindLock(
        Prisma.sql`SELECT id FROM "User" WHERE id IN (${Prisma.join(pair)}) FOR UPDATE`,
        acts.map((act, i) => () => {
          as(pair[i]);
          return act(pair[1 - i]);
        }),
      ),
    );
    expect(rejected).toEqual([]);
    const refused = fulfilled.filter((a) => a.status !== 200);
    expect(refused).toEqual([{ status: 403, code: "NO_LONGER_ADMIN" }]);
    const left = (await Promise.all(pair.map(personOf))).filter(
      (p) => p.role === "ADMIN" && !p.banned,
    );
    expect(left).toHaveLength(1);
  }

  it("both from a report: one is banned, and the other report still waits", async () => {
    const pair = [admin, (await seedUser("ADMIN")).userId];
    const reports = new Map<string, string>();
    for (const id of pair) reports.set(id, await reportAbout(id));
    const act = (other: string) => ban(reports.get(other) ?? "");

    await race([act, act], pair);

    const states = await Promise.all([...reports.values()].map(reportState));
    expect(states).toContainEqual(UNDECIDED);
    expect(states.filter((s) => s.status === "ACTION_TAKEN")).toHaveLength(1);
  });

  it("a report's ban and a role change from the Team page", async () => {
    const pair = [admin, (await seedUser("ADMIN")).userId];
    const report = await reportAbout(pair[1]);
    await race([() => ban(report), demote], pair);
  });
});
