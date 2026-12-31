/**
 * @vitest-environment node
 */

/** What the change-of-email doors check before the change itself. */
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  lookup: vi.fn(),
  request: vi.fn(),
  confirm: vi.fn(),
  undoRequest: vi.fn(),
  undo: vi.fn(),
  stopped: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers.js", () => ({ headers: async () => new Headers() }));
vi.mock("../../lib/auth-session-lookup", () => ({
  lookupSession: () => world.lookup(),
}));
vi.mock("../../lib/auth/sending-stop-policy", () => ({
  sendingStoppedError: () => world.stopped(),
}));
vi.mock("../../lib/auth/email-change", () => ({
  requestEmailChange: (...a: unknown[]) => world.request(...a),
  confirmEmailChange: (...a: unknown[]) => world.confirm(...a),
  requestEmailChangeUndo: (...a: unknown[]) => world.undoRequest(...a),
  undoEmailChange: (...a: unknown[]) => world.undo(...a),
}));

import { APIError } from "better-auth/api";
import { POST as ask } from "@/app/api/user/email-change/route";
import { POST as confirm } from "@/app/api/user/email-change/confirm/route";
import { POST as undo } from "@/app/api/user/email-change/undo/route";
import { POST as askUndo } from "@/app/api/user/email-change/undo/request/route";

const post = (body: object) =>
  new NextRequest("https://x.test/api", {
    method: "POST",
    body: JSON.stringify(body),
  });
const signIn = (minutesAgo: number) =>
  world.lookup.mockResolvedValue({
    kind: "found",
    session: {
      session: {
        id: "s1",
        createdAt: new Date(Date.now() - minutesAgo * 60_000),
      },
      user: { id: "u1", role: "USER", banned: false },
    },
  });

beforeEach(() => {
  vi.clearAllMocks();
  signIn(1);
  world.stopped.mockResolvedValue(null);
  for (const fn of [world.request, world.confirm, world.undo]) {
    fn.mockResolvedValue(null);
  }
});

it("needs a sign-in from the last 15 minutes to ask and to confirm", async () => {
  signIn(16);
  for (const res of [
    await ask(post({ email: "a@example.com" })),
    await confirm(post({ code: "123456" })),
  ]) {
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "REAUTH_REQUIRED" });
  }
  expect(world.request).not.toHaveBeenCalled();
  expect(world.confirm).not.toHaveBeenCalled();
});

it("reads the address without case or spaces", async () => {
  expect((await ask(post({ email: " Asha@Example.COM " }))).status).toBe(200);
  expect(world.request).toHaveBeenCalledWith("u1", "asha@example.com");
});

it("says when no mail can be sent, before anything is saved", async () => {
  world.stopped.mockResolvedValue(
    new APIError("SERVICE_UNAVAILABLE", {
      code: "EMAIL_SENDING_STOPPED",
      message: "Try again later.",
    }),
  );
  for (const door of [ask, askUndo]) {
    const res = await door(post({ email: "a@example.com" }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      code: "EMAIL_SENDING_STOPPED",
      error: "Try again later.",
    });
  }
  expect(world.request).not.toHaveBeenCalled();
  expect(world.undoRequest).not.toHaveBeenCalled();
});

it("answers a refusal with its code and a sentence", async () => {
  world.confirm.mockResolvedValue("EMAIL_TAKEN");
  const res = await confirm(post({ code: "123456" }));
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({
    code: "EMAIL_TAKEN",
    error: "Another account uses that address, so nothing was changed.",
  });
});

it("undoes signed out, by the link's token alone", async () => {
  world.lookup.mockResolvedValue({ kind: "none" });
  expect((await askUndo(post({ email: "old@example.com" }))).status).toBe(200);
  expect((await undo(post({ token: "tok_1" }))).status).toBe(200);
  expect(world.undo).toHaveBeenCalledWith("tok_1");
  expect((await undo(post({ token: "../x" }))).status).toBe(400);

  world.undo.mockResolvedValue({ erasureUnderWay: true });
  const res = await undo(post({ token: "tok_1" }));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ status: true, erasureUnderWay: true });
});
