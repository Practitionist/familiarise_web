/**
 * @vitest-environment node
 */

/**
 * A console door writes exactly one OpsActionLog row carrying the
 * actor and the reason, in the door's own transaction; no reason, no door.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/auth-helpers", () => ({
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: { user: { id: "staff_1", role: "STAFF" } },
    };
  }),
}));

const create = vi.hoisted(() =>
  vi.fn(async function (_args: unknown) {
    return { id: "row" };
  }),
);
const tx = vi.hoisted(() => ({ opsActionLog: { create } }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    opsActionLog: { create: (a: unknown) => create(a) },
  },
}));

const scheduled = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api/after-safe", () => ({
  scheduleAfter: (task: () => unknown) => scheduled(task),
}));

import { NextRequest } from "next/server";
import { z } from "zod";
import { withOpsAction } from "../../lib/backoffice/ops-action-log";
import { NO_REASON_GIVEN } from "../../lib/backoffice/ops-reason";

const door = withOpsAction(
  "appointments.manage",
  "class.note",
  { classId: z.string() },
  {
    mode: "tx",
    run: async (_tx, ctx) => ({
      target: { kind: "Class", id: ctx.body.classId },
      response: { ok: true },
    }),
  },
);

const post = (body: unknown) =>
  door(
    new NextRequest("https://x.test/api", {
      method: "POST",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({} as never) },
  );

beforeEach(() => {
  create.mockClear();
  scheduled.mockClear();
});

it("writes one row with the actor, the role and the reason", async () => {
  const res = await post({ classId: "cls_1", reason: "learner asked twice" });
  expect(res.status).toBe(200);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    data: {
      actorUserId: "staff_1",
      actorRole: "STAFF",
      surface: "appointments.manage",
      action: "class.note",
      targetKind: "Class",
      targetId: "cls_1",
      reason: "learner asked twice",
    },
  });
});

it("refuses a door without a reason and writes nothing", async () => {
  const res = await post({ classId: "cls_1", reason: "ok" });
  expect(res.status).toBe(400);
  expect(create).not.toHaveBeenCalled();
});

it("refuses a body with no reason at all, with the reason's own message, before the door runs", async () => {
  const res = await post({ classId: "cls_1" });
  expect(res.status).toBe(400);
  await expect(res.json()).resolves.toEqual({
    error: "Give a reason of at least 5 characters.",
    code: "INVALID_BODY",
  });
  expect(create).not.toHaveBeenCalled();
});

describe("reasonRequired", () => {
  const ran = vi.fn();
  const asked = vi.fn();
  const optional = withOpsAction(
    "appointments.manage",
    "class.note",
    { classId: z.string(), final: z.boolean() },
    {
      mode: "tx",
      run: async (_tx, ctx) => {
        ran(ctx.body);
        return {
          target: { kind: "Class", id: ctx.body.classId },
          response: { ok: true },
        };
      },
    },
    {
      reasonRequired: (body) => {
        asked(body);
        return body.final;
      },
    },
  );
  const send = (body: unknown) =>
    optional(
      new NextRequest("https://x.test/api", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({} as never) },
    );
  const REFUSED = {
    error: "Give a reason of at least 5 characters.",
    code: "INVALID_BODY",
  };

  beforeEach(() => {
    ran.mockClear();
    asked.mockClear();
  });

  it("the constant is a reason the column and its readers accept", () => {
    expect(NO_REASON_GIVEN).toBe("No reason given");
    expect(NO_REASON_GIVEN.length).toBeGreaterThanOrEqual(5);
  });

  it("logs the fixed reason when the body needs none and sends none", async () => {
    const res = await send({ classId: "cls_1", final: false });
    expect(res.status).toBe(200);
    expect(asked).toHaveBeenCalledWith({ classId: "cls_1", final: false });
    // The door sees the same reason the row stores.
    expect(ran).toHaveBeenCalledWith({
      classId: "cls_1",
      final: false,
      reason: NO_REASON_GIVEN,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({
      data: {
        actorUserId: "staff_1",
        actorRole: "STAFF",
        surface: "appointments.manage",
        action: "class.note",
        targetKind: "Class",
        targetId: "cls_1",
        reason: "No reason given",
      },
    });
  });

  it("still refuses a missing reason when the body needs one", async () => {
    const res = await send({ classId: "cls_1", final: true });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(REFUSED);
    expect(ran).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("keeps a reason that is sent, as typed and trimmed, on either branch", async () => {
    for (const final of [false, true]) {
      create.mockClear();
      const res = await send({
        classId: "cls_1",
        final,
        reason: "  learner asked twice  ",
      });
      expect(res.status).toBe(200);
      expect(create.mock.calls[0][0]).toMatchObject({
        data: { reason: "learner asked twice" },
      });
    }
  });

  it.each([
    ["too short", "ok"],
    ["empty", ""],
    ["blank once trimmed", "       "],
    ["null", null],
    ["a number", 12345],
  ])(
    "cannot turn a reason that is sent but %s into an accepted one",
    async (_case, reason) => {
      for (const final of [false, true]) {
        const res = await send({ classId: "cls_1", final, reason });
        expect(res.status).toBe(400);
        await expect(res.json()).resolves.toEqual(REFUSED);
      }
      // A reason that is sent is judged by the schema alone.
      expect(asked).not.toHaveBeenCalled();
      expect(ran).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("refuses a body the door's own shape rejects, without asking whether it needs a reason", async () => {
    const res = await send({ classId: "cls_1" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_BODY");
    expect(asked).not.toHaveBeenCalled();
    expect(ran).not.toHaveBeenCalled();
  });

  it("refuses a body that is not an object", async () => {
    for (const body of [null, [], "text"]) {
      const res = await send(body);
      expect(res.status).toBe(400);
    }
    expect(ran).not.toHaveBeenCalled();
  });

  it("a door without the option never gains the fixed reason", async () => {
    const res = await post({ classId: "cls_1" });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual(REFUSED);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("afterCommit", () => {
  const sideEffect = vi.fn();
  const doorWithEffect = withOpsAction(
    "appointments.manage",
    "class.note",
    { classId: z.string() },
    {
      mode: "tx",
      run: async (_tx, ctx) => ({
        target: { kind: "Class", id: ctx.body.classId },
        response: { ok: true },
        afterCommit: sideEffect,
      }),
    },
  );
  const postWithEffect = () =>
    doorWithEffect(
      new NextRequest("https://x.test/api", {
        method: "POST",
        body: JSON.stringify({
          classId: "cls_1",
          reason: "learner asked twice",
        }),
      }),
      { params: Promise.resolve({} as never) },
    );

  it("is scheduled once the transaction commits", async () => {
    expect((await postWithEffect()).status).toBe(200);
    expect(scheduled).toHaveBeenCalledWith(sideEffect);
  });

  // BREAKS IF DELETED: a suspension whose audit row failed would still cancel
  // the user's bookings after the ban itself rolled back.
  it("is not scheduled when the transaction rolls back", async () => {
    create.mockRejectedValueOnce(new Error("audit write failed"));
    expect((await postWithEffect()).status).toBe(500);
    expect(scheduled).not.toHaveBeenCalled();
  });
});

it("a tx door's rollback cleanup runs when its audit row cannot be written, and never after a commit", async () => {
  const cleanup = vi.fn(async () => undefined);
  const holding = withOpsAction(
    "appointments.manage",
    "class.note",
    {},
    {
      mode: "tx",
      run: async (_tx, _ctx, onRollback) => {
        onRollback(cleanup);
        return { target: { kind: "Class", id: "cls_1" }, response: {} };
      },
    },
  );
  const send = () =>
    holding(
      new NextRequest("https://x.test/api", {
        method: "POST",
        body: JSON.stringify({ reason: "learner asked twice" }),
      }),
      { params: Promise.resolve({} as never) },
    );
  expect((await send()).status).toBe(200);
  expect(cleanup).not.toHaveBeenCalled();
  create.mockRejectedValueOnce(new Error("audit insert failed"));
  expect((await send()).status).toBe(500);
  expect(cleanup).toHaveBeenCalledTimes(1);
});
