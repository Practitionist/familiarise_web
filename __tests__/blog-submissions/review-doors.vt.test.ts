/** @vitest-environment node */
/**
 * The staff doors of a blog submission, through their real routes: which transition each status
 * allows, a decision sent twice, and what only an admin may do to a sensitive article.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BlogSubmissionStatus, PlatformRole } from "@prisma/client";

import { matchesWhere } from "../fixtures/fake-object-storage";

const ID = "0190a000-0000-7000-8000-000000000001";
const state = vi.hoisted(() => ({
  role: "STAFF" as PlatformRole,
  row: {} as Record<string, unknown>,
  audit: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/observability/report", () => ({ reportSentryError: vi.fn() }));
vi.mock("@/lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
// The notice has its own test.
vi.mock("@/lib/blog-submissions/status-notice", () => ({
  stageBlogStatusNotice: async () => async () => undefined,
}));
vi.mock("@/lib/auth-helpers", async () => {
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("@/lib/auth/backoffice-permissions")
  >("@/lib/auth/backoffice-permissions");
  return {
    requireBackofficeSurface: async (surface: "blog.review") =>
      hasBackofficePermission(state.role, surface)
        ? { session: { user: { id: "op-1", role: state.role } } }
        : { error: Response.json({ code: "FORBIDDEN" }, { status: 403 }) },
  };
});
vi.mock("@/lib/prisma", () => {
  type Args = { where: Record<string, unknown>; data: object };
  const find = async ({ where }: Args) =>
    matchesWhere(state.row, where) ? { ...state.row } : null;
  const db = {
    blogSubmission: {
      findUnique: find,
      findUniqueOrThrow: find,
      count: async (args: Args) => ((await find(args)) ? 1 : 0),
      updateMany: async ({ where, data }: Args) => {
        if (!matchesWhere(state.row, where)) return { count: 0 };
        Object.assign(state.row, data);
        return { count: 1 };
      },
    },
    opsActionLog: {
      create: async ({ data }: Args) => {
        state.audit.push({ ...data });
        return { id: "ops-row" };
      },
    },
  };
  return {
    default: {
      ...db,
      $transaction: (run: (tx: typeof db) => Promise<unknown>) => run(db),
    },
  };
});

import { PATCH as decide } from "@/app/api/admin/blog-submissions/[submissionId]/route";
import { PATCH as flag } from "@/app/api/admin/blog-submissions/[submissionId]/sensitivity/route";
import { PATCH as publish } from "@/app/api/admin/blog-submissions/[submissionId]/publish/route";

function submission(
  status: BlogSubmissionStatus,
  extra: Record<string, unknown> = {},
) {
  state.row = {
    id: ID,
    status,
    round: 1,
    title: "A title",
    isSensitive: false,
    feedback: null,
    publishedPath: null,
    expertProfile: { id: "expert-1", userId: "user-1" },
    ...extra,
  };
}

async function send(door: typeof decide, body: object) {
  const res = await door(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ submissionId: ID }) },
  );
  const answer: { code?: string } = await res.json();
  return { status: res.status, code: answer.code };
}

const FEEDBACK = "Please add your sources.";
const DOORS = {
  CHANGES_REQUESTED: () =>
    send(decide, {
      decision: "CHANGES_REQUESTED",
      round: 1,
      feedback: FEEDBACK,
    }),
  APPROVED: () => send(decide, { decision: "APPROVED", round: 1 }),
  DECLINED: () =>
    send(decide, { decision: "DECLINED", round: 1, feedback: FEEDBACK }),
  PUBLISHED: () => send(publish, { publishedPath: "/blog/my-article" }),
};
const ALLOWED_FROM: Record<keyof typeof DOORS, BlogSubmissionStatus> = {
  CHANGES_REQUESTED: "SUBMITTED",
  APPROVED: "SUBMITTED",
  DECLINED: "SUBMITTED",
  PUBLISHED: "APPROVED",
};
const STATUSES: BlogSubmissionStatus[] = [
  "SUBMITTED",
  "CHANGES_REQUESTED",
  "APPROVED",
  "DECLINED",
  "PUBLISHED",
];
const doorNames = Object.keys(DOORS) as (keyof typeof DOORS)[];

beforeEach(() => {
  state.role = "STAFF";
  state.audit = [];
});

describe.each(doorNames)("to %s", (to) => {
  it("moves the one status it may leave, once, and logs it", async () => {
    submission(ALLOWED_FROM[to]);

    expect((await DOORS[to]()).status).toBe(200);
    // A second click on the same button.
    expect(await DOORS[to]()).toEqual({ status: 409, code: "STATE_CHANGED" });

    expect(state.row.status).toBe(to);
    expect(state.audit).toHaveLength(1);
    expect(state.audit[0]).toMatchObject({
      actorUserId: "op-1",
      before: { status: ALLOWED_FROM[to] },
      after: { status: to },
    });
  });

  it.each(STATUSES.filter((status) => status !== ALLOWED_FROM[to]))(
    "is refused from %s, for an admin too",
    async (from) => {
      state.role = "ADMIN";
      submission(from);

      expect(await DOORS[to]()).toEqual({ status: 409, code: "STATE_CHANGED" });

      expect(state.row.status).toBe(from);
      expect(state.audit).toEqual([]);
    },
  );
});

it.each(["CHANGES_REQUESTED", "DECLINED"])(
  "%s needs a message to the expert",
  async (decision) => {
    submission("SUBMITTED");
    expect(
      await send(decide, { decision, round: 1, feedback: "  " }),
    ).toMatchObject({ status: 400, code: "FEEDBACK_REQUIRED" });
    expect(state.row.status).toBe("SUBMITTED");
  },
);

it("refuses a decision on a version the reviewer has not read", async () => {
  submission("SUBMITTED", { round: 2 });
  expect(await DOORS.APPROVED()).toMatchObject({ code: "STATE_CHANGED" });
});

it("asks for changes on the third version and not on the fourth", async () => {
  const ask = (round: number) => {
    submission("SUBMITTED", { round });
    return send(decide, {
      decision: "CHANGES_REQUESTED",
      round,
      feedback: FEEDBACK,
    });
  };
  expect((await ask(3)).status).toBe(200);
  expect(await ask(4)).toEqual({ status: 409, code: "ROUND_CAP" });
});

it.each(["/blog/My-Article", "/blog/a/b", "/blog/a-", "blog/a", "/blog/"])(
  "refuses %s as an article's address",
  async (publishedPath) => {
    submission("APPROVED");
    expect((await send(publish, { publishedPath })).status).toBe(400);
  },
);

describe("a sensitive article", () => {
  it("is approved by an admin and never by staff, who may still decline it", async () => {
    submission("SUBMITTED", { isSensitive: true });
    expect(await DOORS.APPROVED()).toEqual({ status: 403, code: "ADMIN_ONLY" });
    expect(state.row.status).toBe("SUBMITTED");

    state.role = "ADMIN";
    expect((await DOORS.APPROVED()).status).toBe(200);

    state.role = "STAFF";
    submission("SUBMITTED", { isSensitive: true });
    expect((await DOORS.DECLINED()).status).toBe(200);
  });

  it("is flagged by staff and unflagged only by an admin", async () => {
    const setFlag = (isSensitive: boolean) =>
      send(flag, { isSensitive, reason: "Gives tax advice" });
    submission("SUBMITTED");

    expect((await setFlag(true)).status).toBe(200);
    expect(await setFlag(false)).toEqual({ status: 403, code: "ADMIN_ONLY" });
    expect(state.row.isSensitive).toBe(true);

    state.role = "ADMIN";
    expect((await setFlag(false)).status).toBe(200);
    expect(state.row.isSensitive).toBe(false);
  });

  it("keeps its flag once decided", async () => {
    state.role = "ADMIN";
    submission("APPROVED", { isSensitive: true });
    expect(
      await send(flag, { isSensitive: false, reason: "Not advice" }),
    ).toMatchObject({ code: "STATE_CHANGED" });
  });
});

it("is closed to a role without blog.review", async () => {
  state.role = "USER";
  submission("SUBMITTED");
  expect((await DOORS.APPROVED()).status).toBe(403);
  expect(state.row.status).toBe("SUBMITTED");
});
