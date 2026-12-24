/**
 * @vitest-environment node
 */

/**
 * The CERT-In access log: every way a session ends is stamped with its reason,
 * a write failure never fails the auth action, and Better Auth's real endpoint
 * paths map to the reasons the hooks record.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: (...args: unknown[]) => reportSentryError(...args),
}));

const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  $executeRaw: vi.fn(),
  session: { findMany: vi.fn(), deleteMany: vi.fn() },
  sessionAccessLog: { findMany: vi.fn() },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import {
  endReasonForPath,
  recordSessionEnds,
  readSessionAccessLog,
  recordSessionStart,
  stampSessionEnds,
  type SessionSnapshot,
} from "../../lib/auth/session-access-log";
import { revokeSessionById } from "../../lib/auth/session-revoke";
import type { PrismaLike } from "../../lib/prisma";

const NOW = new Date("2026-11-02T10:00:00Z");
const live: SessionSnapshot = {
  id: "s-live",
  userId: "u1",
  ipAddress: "203.0.113.7",
  userAgent: "Firefox",
  createdAt: new Date("2026-11-01T10:00:00Z"),
  // Relative to the real clock: the revoke path reads it, and a fixed date lapses.
  expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
};
const lapsed: SessionSnapshot = {
  ...live,
  id: "s-lapsed",
  expiresAt: new Date("2026-11-02T09:00:00Z"),
};
const client = db as unknown as PrismaLike;
// $executeRaw is a template tag: the VALUES rows arrive as the first interpolation.
const stamped = () =>
  (db.$executeRaw.mock.calls.at(-1)?.[1] as { values: unknown[] }).values;

beforeEach(() => {
  vi.clearAllMocks();
  db.$queryRaw.mockResolvedValue([{ ready: true }]);
  db.$executeRaw.mockResolvedValue(1);
});

describe("session access log writes", () => {
  it("writes nothing, and keeps the action alive, until the table exists", async () => {
    db.$queryRaw.mockResolvedValueOnce([{ ready: false }]);
    await expect(
      recordSessionEnds(client, [live], "SIGN_OUT", NOW),
    ).resolves.toBe(false);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    ["a live row signed out", live, "SIGN_OUT", NOW, "SIGN_OUT"],
    ["a live row revoked", live, "REVOKED", NOW, "REVOKED"],
    [
      "a lapsed row presented as a cookie",
      lapsed,
      "EXPIRED_COOKIE",
      lapsed.expiresAt,
      "EXPIRED_COOKIE",
    ],
    ["a lapsed row revoked", lapsed, "REVOKED", lapsed.expiresAt, "EXPIRED"],
    ["a lapsed row swept", lapsed, "EXPIRED", lapsed.expiresAt, "EXPIRED"],
    ["an unclassified delete", live, "UNKNOWN", NOW, "UNKNOWN"],
  ] as const)("stamps %s", async (_label, row, reason, endedAt, endReason) => {
    await expect(recordSessionEnds(client, [row], reason, NOW)).resolves.toBe(
      true,
    );
    expect(stamped()).toEqual(
      expect.arrayContaining([
        row.id,
        row.ipAddress,
        row.createdAt,
        endedAt,
        endReason,
      ]),
    );
  });

  it("never throws on a failed write and reports to Sentry once per process", async () => {
    db.$executeRaw.mockRejectedValue(new Error("connection reset"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      recordSessionEnds(client, [live], "SIGN_OUT", NOW),
    ).resolves.toBe(false);
    db.$queryRaw.mockRejectedValue(new Error("connection reset"));
    await expect(recordSessionStart(live)).resolves.toBeNull();
    await expect(
      recordSessionEnds(client, [live], "REVOKED", NOW),
    ).resolves.toBe(false);
    expect(reportSentryError).toHaveBeenCalledTimes(1);
  });

  it("logs a start once per session with the full stamped client IP", async () => {
    db.$queryRaw.mockResolvedValue([{ userId: "u1" }]);
    await expect(
      recordSessionStart(
        { ...live, ipAddress: "2001:db8:1:2:0:0:0:0" },
        new Headers({ "x-familiarise-client-ip": "2001:db8:1:2::abcd" }),
      ),
    ).resolves.toBe(true);
    const [sql, ...values] = db.$queryRaw.mock.calls.at(-1) ?? [];
    expect(sql.join("?")).toMatch(/ON CONFLICT \("sessionId"\) DO NOTHING/);
    expect(values).toEqual([
      "s-live",
      expect.objectContaining({ values: ["u1"] }),
      "2001:db8:1:2::abcd",
      "Firefox",
      live.createdAt,
    ]);
  });

  it.each([
    ["an erased account", [{ userId: null }], false],
    ["a session whose end was logged first", [], null],
  ])("answers what the log read for %s", async (_label, rows, answer) => {
    db.$queryRaw.mockResolvedValue(rows);
    await expect(recordSessionStart(live)).resolves.toBe(answer);
  });

  it("an app revoke reads and deletes with the caller's predicate, then stamps on request", async () => {
    db.session.findMany.mockResolvedValue([live]);
    db.session.deleteMany.mockResolvedValue({ count: 1 });
    const { revoked, ended } = await revokeSessionById(client, "u1", "s-live");
    const where = { id: "s-live", userId: "u1" };
    expect(revoked).toBe(1);
    expect(db.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where }),
    );
    expect(db.session.deleteMany).toHaveBeenCalledWith({ where });
    expect(db.$executeRaw).not.toHaveBeenCalled();
    await expect(stampSessionEnds(ended)).resolves.toBe(0);
    expect(stamped()).toEqual(expect.arrayContaining(["u1", "REVOKED"]));
  });
});

describe("end stamps at scale and after erasure", () => {
  type Joined = { values: unknown[]; sql: string };
  const joined = (call: number) => db.$executeRaw.mock.calls[call][1] as Joined;

  it("chunks a large sweep into 1,000-row statements and reports a failed chunk", async () => {
    const many = Array.from({ length: 2001 }, (_, i) => ({
      ...live,
      id: `s-${i}`,
    }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    db.$executeRaw
      .mockResolvedValueOnce(1000)
      .mockRejectedValueOnce(new Error("bind limit"))
      .mockResolvedValueOnce(1);
    await expect(recordSessionEnds(client, many, "REVOKED", NOW)).resolves.toBe(
      false,
    );
    expect(db.$executeRaw).toHaveBeenCalledTimes(3);
    expect(joined(0).values).toContain("s-999");
    expect(joined(0).values).not.toContain("s-1000");
    expect(joined(2).values).toContain("s-2000");
  });

  it("links a created row only to a live, unerased user, under a share lock", async () => {
    await recordSessionEnds(client, [live], "REVOKED", NOW);
    expect(joined(0).sql).toMatch(
      /SELECT u\."id" FROM "User" u\s+WHERE u\."id" = \? AND u\."erasedAt" IS NULL\s+FOR SHARE/,
    );
    expect(joined(0).values).toContain("u1");
  });

  it("writes a NULL link for an erased account and skips the lock under held session locks", async () => {
    await stampSessionEnds(
      [{ sessions: [live], reason: "REVOKED", endedAt: NOW }],
      { forgetUser: true },
    );
    expect(joined(0).sql).not.toContain("users");
    expect(joined(0).values).not.toContain("u1");

    await recordSessionEnds(client, [live], "EXPIRED", NOW, {
      sessionsLocked: true,
    });
    expect(joined(1).sql).toContain('u."erasedAt" IS NULL');
    expect(joined(1).sql).not.toContain("FOR SHARE");
  });
});

describe("DPDP export read", () => {
  it("returns the newest 500 rows and flags the older ones it left out", async () => {
    const rows = Array.from({ length: 501 }, (_, i) => ({ startedAt: i }));
    db.sessionAccessLog.findMany.mockResolvedValueOnce(rows);
    const read = await readSessionAccessLog("u1");
    expect(db.sessionAccessLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "u1" }, take: 501 }),
    );
    expect(read.rows).toHaveLength(500);
    expect(read.truncated).toBe(true);

    db.sessionAccessLog.findMany.mockResolvedValueOnce(rows.slice(0, 500));
    await expect(readSessionAccessLog("u1")).resolves.toMatchObject({
      truncated: false,
    });
  });
});

describe("Better Auth 1.7.7 delete paths on a real instance", () => {
  const APP = "http://localhost:3000";
  const mem = {
    user: [] as Record<string, unknown>[],
    session: [] as Record<string, unknown>[],
    account: [] as Record<string, unknown>[],
    verification: [] as Record<string, unknown>[],
  };
  const started: string[] = [];
  const ended: string[] = [];
  const auth = betterAuth({
    secret: "test-secret-that-is-at-least-32-characters",
    baseURL: APP,
    database: memoryAdapter(mem),
    emailAndPassword: { enabled: true },
    databaseHooks: {
      session: {
        create: { after: async (s) => void started.push(s.id) },
        delete: {
          after: async (_s, ctx) =>
            void ended.push(endReasonForPath(ctx?.path)),
        },
      },
    },
  });
  const call = (path: string, body?: unknown, cookie?: string) =>
    auth.handler(
      new Request(`${APP}/api/auth${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          origin: APP,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(cookie ? { cookie } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const cookieOf = (res: Response) =>
    (res.headers.get("set-cookie") ?? "")
      .split(/,(?=\s*[\w.-]+=)/)
      .map((c) => c.split(";")[0].trim())
      .filter((c) => c.includes("session_token="))
      .join("; ");
  const credentials = { email: "a@example.test", password: "correct-horse-1" };
  const signIn = async () =>
    cookieOf(await call("/sign-in/email", credentials));

  it("classifies sign-out, an expired cookie and a revocation", async () => {
    await call("/sign-up/email", { ...credentials, name: "A" });

    await call("/sign-out", {}, await signIn());
    const expiring = await signIn();
    for (const row of mem.session) row.expiresAt = new Date(Date.now() - 1000);
    await call("/get-session", undefined, expiring);
    await signIn();
    await call("/revoke-other-sessions", {}, await signIn());

    expect(started.length).toBeGreaterThanOrEqual(4);
    expect(ended).toEqual(["SIGN_OUT", "EXPIRED_COOKIE", "REVOKED"]);
  });
});
