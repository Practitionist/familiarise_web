/** @vitest-environment node */
/** Withdrawing through its real route: who may, in which status, what is deleted and that the cap frees. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BlogSubmissionStatus } from "@prisma/client";

import { matchesWhere } from "../fixtures/fake-object-storage";

const ID = "0190a000-0000-7000-8000-000000000001";
type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  viewer: "author",
  rows: [] as Record<string, unknown>[],
  files: [] as Record<string, unknown>[],
  deleted: [] as string[],
}));

vi.mock("@/lib/observability/report", () => ({
  reportSentryError: vi.fn(),
  reportSentryMessage: vi.fn(),
}));
vi.mock("@/lib/blog-submissions/status-notice", () => ({
  stageBlogStatusNotice: vi.fn(),
}));
vi.mock("@/lib/supabase-storage-core", () => ({
  deleteAsset: async (_bucket: string, path: string) => {
    state.deleted.push(path);
    return true;
  },
}));
vi.mock("@/lib/compliance/erasure/live-owner", () => ({
  lockUnerasedUserTx: async () => true,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: state.viewer } },
  }),
}));
vi.mock("@/lib/prisma", () => {
  type Args = { where: Record<string, unknown> };
  // The fixture matcher reads no relations, so the owner is compared here.
  const rowsMatching = ({ expertProfile, ...where }: Row) =>
    state.rows.filter(
      (row) =>
        matchesWhere(row, where) &&
        (expertProfile as { userId: string }).userId === row.ownerId,
    );
  const filesMatching = ({ submission }: { submission: Row }) => {
    const ids = rowsMatching(submission).map((row) => row.id);
    return state.files.filter((file) => ids.includes(file.submissionId));
  };
  const db = {
    blogSubmission: {
      count: async ({ where }: Args) => rowsMatching(where).length,
      deleteMany: async ({ where }: Args) => {
        const gone = rowsMatching(where);
        state.rows = state.rows.filter((row) => !gone.includes(row));
        return { count: gone.length };
      },
    },
    blogSubmissionFile: {
      findMany: async ({ where }: { where: { submission: Row } }) =>
        filesMatching(where),
      deleteMany: async ({ where }: { where: { submission: Row } }) => {
        const gone = filesMatching(where);
        state.files = state.files.filter((file) => !gone.includes(file));
        return { count: gone.length };
      },
    },
  };
  return {
    default: {
      ...db,
      // Rolls back what a throwing transaction deleted.
      $transaction: async (run: (tx: typeof db) => Promise<unknown>) => {
        const before = { rows: state.rows, files: state.files };
        try {
          return await run(db);
        } catch (error) {
          Object.assign(state, before);
          throw error;
        }
      },
    },
  };
});

import { DELETE } from "@/app/api/consultant/blog-submissions/[submissionId]/route";
import { MAX_OPEN_SUBMISSIONS } from "@/lib/blog-submissions/contract";
import { openSubmissionsOf } from "@/lib/blog-submissions/submit";

function seed(status: BlogSubmissionStatus, id = ID) {
  state.rows.push({
    id,
    status,
    expertProfileId: "expert-1",
    ownerId: "author",
  });
  state.files.push({ submissionId: id, storagePath: `articles/author/${id}` });
}

const withdraw = async (id = ID) => {
  const res = await DELETE(new Request("http://localhost/x"), {
    params: Promise.resolve({ submissionId: id }),
  });
  const body: { code?: string } = await res.json();
  return { status: res.status, code: body.code };
};

beforeEach(() => {
  state.viewer = "author";
  state.rows = [];
  state.files = [];
  state.deleted = [];
});

it.each(["SUBMITTED", "CHANGES_REQUESTED"] as const)(
  "deletes a %s article, its file rows and then its objects",
  async (status) => {
    seed(status);
    expect(await withdraw()).toEqual({ status: 200, code: undefined });
    expect(state.rows).toEqual([]);
    expect(state.files).toEqual([]);
    expect(state.deleted).toEqual([`articles/author/${ID}`]);
  },
);

describe("refusals keep everything", () => {
  it.each(["APPROVED", "DECLINED", "PUBLISHED"] as const)(
    "answers a conflict for a %s article",
    async (status) => {
      seed(status);
      expect(await withdraw()).toEqual({
        status: 409,
        code: "ALREADY_DECIDED",
      });
      expect([state.rows.length, state.files.length, state.deleted]).toEqual([
        1,
        1,
        [],
      ]);
    },
  );

  it("answers not found for another person's article", async () => {
    seed("SUBMITTED");
    state.viewer = "someone-else";
    expect(await withdraw()).toEqual({ status: 404, code: "NOT_FOUND" });
    expect([state.rows.length, state.files.length, state.deleted]).toEqual([
      1,
      1,
      [],
    ]);
  });
});

it("frees a slot under the open cap", async () => {
  for (const n of [1, 2, 3]) seed("SUBMITTED", `${ID.slice(0, -1)}${n}`);
  const open = () =>
    state.rows.filter((row) =>
      matchesWhere(row, openSubmissionsOf("expert-1")),
    ).length;
  expect(open()).toBe(MAX_OPEN_SUBMISSIONS);
  await withdraw();
  expect(open()).toBe(MAX_OPEN_SUBMISSIONS - 1);
});
