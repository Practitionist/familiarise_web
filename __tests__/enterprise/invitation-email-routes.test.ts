/**
 * @vitest-environment node
 */

/** What managers see of an invitation's email (never its error, body or row) and how they send it again. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Inv = {
  id: string;
  token: string;
  email: string;
  role: string;
  persona: string | null;
  status: string;
  expiresAt: Date;
  createdAt: Date;
  inviterId: string;
  organizationId: string;
};
type Row = {
  entityRef: string;
  status: string;
  lastError: string | null;
  createdAt: Date;
};

const store: { invitations: Inv[]; outbox: Row[] } = vi.hoisted(() => ({
  invitations: [],
  outbox: [],
}));
const mockRequireOrgAccess = vi.hoisted(() => vi.fn());
const mockAttemptOne = vi.hoisted(() => vi.fn());
const mockStageEmail = vi.hoisted(() => vi.fn());
const mockStageNotSent = vi.hoisted(() => vi.fn());
const mockStop = vi.hoisted(() => vi.fn());
const mockUse = vi.hoisted(() => vi.fn());

type Where = { [K in keyof Inv]?: Inv[K] | { in: Inv[K][] } };
const byWhere = vi.hoisted(
  () => (where: Where) =>
    store.invitations.find((i) =>
      Object.entries(where).every(([k, v]) => {
        const value = i[k as keyof Inv];
        return typeof v === "object" && v !== null && "in" in v
          ? (v.in as unknown[]).includes(value)
          : value === v;
      }),
    ) ?? null,
);

/** The one write that keeps a link: refused by the clock, as Postgres does, once the time has run out. */
const mockRefresh = vi.hoisted(() =>
  vi.fn(
    async (
      _sql: TemplateStringsArray,
      expiresAt: Date,
      role: string,
      persona: string | null,
      id: string,
    ) => {
      const inv = byWhere({ id, status: "PENDING" });
      if (!inv || inv.expiresAt <= new Date()) return 0;
      Object.assign(inv, { expiresAt, role, persona });
      return 1;
    },
  ),
);

const mockTx = vi.hoisted(() => ({
  orgMembership: { findFirst: vi.fn(async () => null) },
  user: { findUnique: vi.fn(async () => null) },
  invitation: {
    findFirst: vi.fn(async ({ where }: { where: Where }) => {
      const found = byWhere(where);
      return found && { ...found };
    }),
    findMany: vi.fn(
      async ({
        where,
        select,
      }: {
        where: { status?: string };
        select: Record<string, true>;
      }) =>
        store.invitations
          .filter((i) => !where.status || i.status === where.status)
          .sort((a, b) => +a.createdAt - +b.createdAt)
          .map((i) =>
            Object.fromEntries(
              Object.keys(select).map((k) => [k, i[k as keyof Inv]]),
            ),
          ),
    ),
    findUniqueOrThrow: vi.fn(async function ({ where }: { where: Where }) {
      return {
        ...byWhere(where),
      };
    }),
    updateMany: vi.fn(
      async ({ where, data }: { where: Where; data: Partial<Inv> }) => {
        const inv = byWhere(where);
        if (inv) Object.assign(inv, data);
        return { count: inv ? 1 : 0 };
      },
    ),
    create: vi.fn(),
    count: vi.fn(async () => 0),
  },
  orgAuditLog: { create: vi.fn() },
  emailOutbox: {
    findMany: vi.fn(async () =>
      [...store.outbox].sort((a, b) => +b.createdAt - +a.createdAt),
    ),
  },
  emailSendingStop: { findUnique: () => mockStop() },
  $queryRaw: () => mockUse(),
  $executeRaw: mockRefresh,
}));

// Read when a handler runs: imports are hoisted above `mockTx`.
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  get default() {
    return {
      ...mockTx,
      $transaction: (fn: (tx: typeof mockTx) => unknown) => fn(mockTx),
    };
  },
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireOrgAccess: (...a: unknown[]) => mockRequireOrgAccess(...a),
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
  orgInviteLimiter: {},
}));
vi.mock("@/lib/enterprise/governance", async () => ({
  ...(await vi.importActual<typeof import("@/lib/enterprise/governance")>(
    "@/lib/enterprise/governance",
  )),
  hasVerifiedDomain: vi.fn(async () => true),
}));
vi.mock("@/lib/novu/org-workflows", () => ({
  notifyOrgInviteSent: vi.fn(async () => []),
}));
vi.mock("@/lib/novu", () => ({ attemptTrigger: vi.fn() }));
vi.mock("@/lib/email/send-to-recipients", () => ({
  attemptOne: (...a: unknown[]) => mockAttemptOne(...a),
}));
vi.mock("@/lib/email", () => ({
  EMAIL_BUDGET_MS: { AUTH: 8_000, REQUEST: 5_000 },
  attemptStagedEmail: vi.fn(),
  stageOrgInvitationEmail: (...a: unknown[]) => mockStageEmail(...a),
  stageOrgInvitationNotSent: (...a: unknown[]) => mockStageNotSent(...a),
}));

import {
  GET as list,
  POST as invite,
} from "@/app/api/organizations/[orgId]/invitations/route";
import { POST as resend } from "@/app/api/organizations/[orgId]/invitations/[invitationId]/resend/route";
import { POST as sendUnsent } from "@/app/api/organizations/[orgId]/invitations/send-unsent/route";
import {
  CreateInvitationResponseSchema,
  InvitationsListResponseSchema,
  ResendInvitationResponseSchema,
  SendUnsentInvitationsResponseSchema,
} from "@/schemas/organizations";

const DAY = 86_400_000;
const NOW = new Date("2026-12-22T03:30:00Z");

function access(role: string, status = "ACTIVE") {
  return {
    session: { user: { id: `u-${role}`, name: role, email: "m@acme.test" } },
    member: { id: `m-${role}`, role },
    org: { id: "org-1", name: "Acme", status, canSponsor: true, canHost: true },
  };
}
function inv(id: string, overrides: Partial<Inv> = {}): Inv {
  return {
    id,
    token: `tok-${id}`,
    email: `${id}@learner.test`,
    role: "MEMBER",
    persona: "LEARNER",
    status: "PENDING",
    expiresAt: new Date(+NOW + 3 * DAY),
    createdAt: new Date(+NOW - DAY),
    inviterId: "u-owner",
    organizationId: "org-1",
    ...overrides,
  };
}
const row = (
  invitationId: string,
  status: string,
  lastError: string | null,
  ageMs = 0,
): Row => ({
  entityRef: `orgInvite:${invitationId}`,
  status,
  lastError,
  createdAt: new Date(+NOW - ageMs),
});
const req = (method: string, body?: unknown) =>
  new NextRequest("https://app.test/api/organizations/org-1/invitations", {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const callResend = (invitationId: string) =>
  resend(req("POST"), {
    params: Promise.resolve({ orgId: "org-1", invitationId }),
  });
const callSendUnsent = () =>
  sendUnsent(req("POST"), { params: Promise.resolve({ orgId: "org-1" }) });

const createsInvitation = () =>
  mockTx.invitation.create.mockImplementation(async function ({
    data,
  }: {
    data: Partial<Inv>;
  }) {
    return { ...inv("new"), ...data };
  });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  store.invitations = [];
  store.outbox = [];
  mockRequireOrgAccess.mockResolvedValue(access("OWNER"));
  mockStop.mockResolvedValue(null);
  mockUse.mockResolvedValue([{ used: 0, oldest: null }]);
  mockStageEmail.mockImplementation(async function (args: { email: string }) {
    return {
      emailType: "ORG_INVITATION",
      staged: { id: `row-${args.email}`, idempotencyKey: "k" },
      message: { from: "f", to: args.email, subject: "s", html: "h" },
    };
  });
  mockAttemptOne.mockResolvedValue({ sent: true, stoppedBy: null });
});
afterEach(() => vi.useRealTimers());

describe("GET: each invitation's email delivery", () => {
  it("maps the newest outbox row to a state and returns nothing else about the email", async () => {
    store.invitations = [
      "sent",
      "sending",
      "unconfirmed",
      "capped",
      "none",
      "newest",
    ].map((id) => inv(id));
    store.outbox = [
      row("sent", "SENT", null),
      row("sending", "PENDING", null),
      row("unconfirmed", "DEAD_LETTER", "review:delivery_unconfirmed: timeout"),
      row("capped", "DEAD_LETTER", "capped:org_daily_invitations"),
      row("newest", "SENT", null, 60_000),
      row("newest", "DEAD_LETTER", "stopped:daily_quota: not sent"),
    ];
    mockUse.mockResolvedValue([
      { used: 12, oldest: new Date(+NOW - 3_600_000) },
    ]);

    const res = await list(req("GET"), {
      params: Promise.resolve({ orgId: "org-1" }),
    });
    const json = await res.json();
    const body = InvitationsListResponseSchema.parse(json);

    expect(
      Object.fromEntries(body.data.map((i) => [i.id, i.emailDelivery])),
    ).toEqual({
      sent: "sent",
      sending: "sending",
      unconfirmed: "not_sent",
      capped: "daily_limit",
      none: "not_sent",
      newest: "not_sent",
    });
    expect(Object.keys(json.data[0]).sort()).toEqual([
      "createdAt",
      "email",
      "emailDelivery",
      "expiresAt",
      "id",
      "inviterId",
      "persona",
      "role",
      "status",
      "token",
    ]);
    expect(JSON.stringify(json)).not.toMatch(
      /lastError|resendId|htmlBody|review:|capped:/,
    );
    expect(body.emailAllowance).toEqual({ limit: 30, used: 12, freesAt: null });
    expect(body.sendingStop).toBeNull();
  });
});

describe("POST resend: Send again", () => {
  it("keeps the link, moves the expiry 14 days out, audits a re-send and sends one email", async () => {
    store.invitations = [inv("a")];

    const res = await callResend("a");
    const body = ResendInvitationResponseSchema.parse(await res.json());

    expect(res.status).toBe(200);
    expect(body.delivery).toBe("sent");
    expect(body.newLink).toBe(false);
    expect(store.invitations).toEqual([
      inv("a", { expiresAt: new Date(+NOW + 14 * DAY) }),
    ]);
    expect(mockTx.orgAuditLog.create.mock.calls[0][0].data.action).toBe(
      "INVITE_RESENT",
    );
    expect(mockStageEmail).toHaveBeenCalledTimes(1);
    expect(mockStageEmail.mock.calls[0][0].inviteUrl).toBe(
      "https://app.test/organizations/invite/tok-a",
    );
    expect(mockAttemptOne).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["still marked pending", "PENDING"],
    ["marked expired", "EXPIRED"],
  ])(
    "answers with a new link for an expired invitation %s, and emails that one",
    async (_, status) => {
      store.invitations = [
        inv("a", { status, expiresAt: new Date(+NOW - DAY) }),
      ];
      createsInvitation();

      const res = await callResend("a");
      const body = ResendInvitationResponseSchema.parse(await res.json());

      expect(res.status).toBe(200);
      expect(body).toMatchObject({
        newLink: true,
        invitation: {
          id: "new",
          expiresAt: new Date(+NOW + 14 * DAY).toISOString(),
        },
      });
      expect(store.invitations[0]).toMatchObject({
        token: "tok-a",
        status: "EXPIRED",
        expiresAt: new Date(+NOW - DAY),
      });
      expect(mockStageEmail.mock.calls[0][0].inviteUrl).toBe(
        "https://app.test/organizations/invite/tok-new",
      );
    },
  );

  it("refuses a MAINTAINER on an OWNER invitation before any write", async () => {
    mockRequireOrgAccess.mockResolvedValue(access("MAINTAINER"));
    store.invitations = [inv("o", { role: "OWNER", persona: null })];

    const res = await callResend("o");

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ROLE_REQUIRES_OWNER");
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ["an accepted invitation", inv("a", { status: "ACCEPTED" }), "ACTIVE", 409],
    ["a canceled invitation", inv("a", { status: "CANCELED" }), "ACTIVE", 409],
    ["a suspended organisation", inv("a"), "SUSPENDED", 409],
    [
      "another organisation's invitation",
      inv("a", { organizationId: "org-2" }),
      "ACTIVE",
      404,
    ],
  ])(
    "answers %s with %s and writes nothing",
    async (_, invitation, orgStatus, code) => {
      mockRequireOrgAccess.mockResolvedValue(access("OWNER", orgStatus));
      store.invitations = [invitation];

      expect((await callResend("a")).status).toBe(code);
      expect(mockRefresh).not.toHaveBeenCalled();
    },
  );

  it("never makes an invitation again that was revoked while the request ran", async () => {
    store.invitations = [inv("a")];
    // Revoked after the route read it, before its transaction.
    mockStop.mockImplementation(async () => {
      store.invitations[0].status = "CANCELED";
      return null;
    });

    const res = await callResend("a");

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("INVITATION_NOT_PENDING");
    expect(mockTx.invitation.create).not.toHaveBeenCalled();
    expect(mockStageEmail).not.toHaveBeenCalled();
  });

  it("keeps the role the invitation has now, not the one the request read", async () => {
    store.invitations = [inv("a")];
    mockStop.mockImplementation(async () => {
      Object.assign(store.invitations[0], { role: "MANAGER", persona: null });
      return null;
    });

    expect((await callResend("a")).status).toBe(200);
    expect(store.invitations[0]).toMatchObject({
      role: "MANAGER",
      persona: null,
    });
  });

  it("is refused while sending is stopped, naming the time, and refreshes nothing", async () => {
    store.invitations = [inv("a")];
    const until = new Date("2026-12-23T00:00:00Z");
    mockStop.mockResolvedValue({ reason: "DAILY_QUOTA", until });

    const res = await callResend("a");

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      code: "EMAIL_SENDING_STOPPED",
      sendingStop: { reason: "DAILY_QUOTA", until: until.toISOString() },
    });
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("is refused at the daily limit with the time a send frees up, and writes nothing", async () => {
    store.invitations = [inv("a")];
    const oldest = new Date(+NOW - 20 * 3_600_000);
    mockUse.mockResolvedValue([{ used: 30, oldest }]);

    const res = await callResend("a");

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      code: "INVITE_EMAIL_DAILY_LIMIT",
      freesAt: new Date(+oldest + DAY).toISOString(),
    });
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockTx.orgAuditLog.create).not.toHaveBeenCalled();
    expect(mockStageEmail).not.toHaveBeenCalled();
  });
});

describe("POST send-unsent: Send all unsent", () => {
  it("re-sends only pending invitations whose email did not go, oldest first, and a MAINTAINER skips governance roles", async () => {
    mockRequireOrgAccess.mockResolvedValue(access("MAINTAINER"));
    store.invitations = [
      inv("newer", { createdAt: new Date(+NOW - DAY) }),
      inv("older", { createdAt: new Date(+NOW - 2 * DAY) }),
      inv("owner", { role: "OWNER", persona: null }),
      inv("delivered"),
      inv("accepted", { status: "ACCEPTED" }),
      inv("capped", { createdAt: new Date(+NOW - DAY / 2) }),
    ];
    store.outbox = [
      row("delivered", "SENT", null),
      row("capped", "DEAD_LETTER", "capped:org_daily_invitations"),
      row("newer", "DEAD_LETTER", "review:delivery_unconfirmed: timeout"),
    ];

    const res = await callSendUnsent();
    const body = SendUnsentInvitationsResponseSchema.parse(await res.json());

    expect(res.status).toBe(200);
    const resent = mockStageEmail.mock.calls.map(([args]) => args.email);
    expect(resent).toEqual([
      "older@learner.test",
      "newer@learner.test",
      "capped@learner.test",
    ]);
    expect(body).toMatchObject({
      reissued: 3,
      sent: 3,
      ownerOnly: 1,
      remaining: 0,
    });
  });

  it("stops at 20 s and answers with the unsent invitations it did not reach", async () => {
    store.invitations = Array.from({ length: 30 }, (_, i) =>
      inv(`i${i}`, { createdAt: new Date(+NOW - (40 - i) * 60_000) }),
    );
    mockAttemptOne.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 2_000);
      return { sent: true, stoppedBy: null };
    });

    const body = SendUnsentInvitationsResponseSchema.parse(
      await (await callSendUnsent()).json(),
    );

    expect(body.reissued).toBe(10);
    expect(body.remaining).toBe(20);
  });
});

describe("POST send-unsent at the daily limit", () => {
  const oldest = new Date(+NOW - 20 * 3_600_000);

  it("answers 429 with the time a send frees up when it could send none, and writes nothing", async () => {
    store.invitations = [inv("a"), inv("b")];
    mockUse.mockResolvedValue([{ used: 30, oldest }]);

    const res = await callSendUnsent();

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      code: "INVITE_EMAIL_DAILY_LIMIT",
      freesAt: new Date(+oldest + DAY).toISOString(),
    });
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockTx.orgAuditLog.create).not.toHaveBeenCalled();
    expect(mockStageEmail).not.toHaveBeenCalled();
  });

  it("answers 200 with what it sent when the limit comes after the first", async () => {
    store.invitations = [inv("a"), inv("b")];
    mockUse
      .mockResolvedValueOnce([{ used: 29, oldest }])
      .mockResolvedValue([{ used: 30, oldest }]);

    const res = await callSendUnsent();

    expect(res.status).toBe(200);
    expect(
      SendUnsentInvitationsResponseSchema.parse(await res.json()),
    ).toMatchObject({
      reissued: 1,
      remaining: 1,
      dailyLimit: { freesAt: new Date(+oldest + DAY).toISOString() },
    });
  });
});

describe("POST send-unsent: what each invitation got", () => {
  it("says how many expired ones got a new link", async () => {
    store.invitations = [
      inv("lapsed", { expiresAt: new Date(+NOW - DAY) }),
      inv("live"),
    ];
    createsInvitation();

    const body = SendUnsentInvitationsResponseSchema.parse(
      await (await callSendUnsent()).json(),
    );

    expect(body).toMatchObject({ reissued: 2, sent: 2, newLinks: 1 });
  });

  it("leaves one alone whose email another request sent while this one ran", async () => {
    store.invitations = [inv("a"), inv("b")];
    mockAttemptOne.mockImplementation(async () => {
      store.outbox.push(row("b", "SENT", null));
      return { sent: true, stoppedBy: null };
    });

    const body = SendUnsentInvitationsResponseSchema.parse(
      await (await callSendUnsent()).json(),
    );

    expect(mockStageEmail.mock.calls.map(([args]) => args.email)).toEqual([
      "a@learner.test",
    ]);
    expect(body).toMatchObject({ reissued: 2, sent: 2, notSent: 0 });
  });
});

describe("POST send-unsent: emails that keep failing", () => {
  it("reaches every unsent invitation in turn, though the first ones fail each time", async () => {
    store.invitations = Array.from({ length: 14 }, (_, i) =>
      inv(`i${i}`, { createdAt: new Date(+NOW - (40 - i) * 60_000) }),
    );
    mockAttemptOne.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 2_000);
      const { email } = mockStageEmail.mock.calls.at(-1)![0];
      store.outbox.push({
        ...row(email.split("@")[0], "DEAD_LETTER", "suppressed:BOUNCE"),
        createdAt: new Date(),
      });
      return { sent: false, stoppedBy: null };
    });

    await callSendUnsent();
    await callSendUnsent();

    const tried = mockStageEmail.mock.calls.map(([args]) => args.email);
    expect(tried).toHaveLength(20);
    expect(new Set(tried).size).toBe(14);
  });
});

describe("the daily invitation email limit", () => {
  it("records the 31st invitation's email as not sent, and the invitation is still issued", async () => {
    mockUse.mockResolvedValue([
      { used: 30, oldest: new Date(+NOW - 3_600_000) },
    ]);
    createsInvitation();

    const res = await invite(
      req("POST", {
        email: "new@learner.test",
        role: "MEMBER",
        persona: "LEARNER",
      }),
      { params: Promise.resolve({ orgId: "org-1" }) },
    );
    const body = CreateInvitationResponseSchema.parse(await res.json());

    expect(res.status).toBe(201);
    expect(body.emailDelivery).toBe("daily_limit");
    expect(mockStageEmail).not.toHaveBeenCalled();
    expect(mockStageNotSent).toHaveBeenCalledTimes(1);
    expect(mockStageNotSent.mock.calls[0][1]).toMatchObject({
      entityRef: "orgInvite:new",
    });
  });
});
