/**
 * The stored request against real Postgres: `stage()` writes the headers and
 * tags the inline attempt sends, a rollback takes them with the row, and after
 * an inline failure the relay sends the same bytes under the same key, for an
 * organisation-funded learner's reminder and a co-presenter's notice alike.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";

const mockInlineSend = vi.hoisted(() => vi.fn());
vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(function () {
    return {
      emails: { send: (...args: unknown[]) => mockInlineSend(...args) },
    };
  }),
}));

import prisma from "../../lib/prisma";
import {
  runEmailRetryTick,
  type RelaySender,
} from "../../jobs/email/retry-failed-emails";
import { attempt, stage, type RenderedEmail } from "../../lib/email/deliver";
import {
  buildEmailUnsubscribeUrl,
  listUnsubscribeHeaders,
} from "../../lib/email/unsubscribe";
import { scopedRelayStore } from "./harness-email-relay";
import { seedUser } from "./seed";
import { jobEnvironment } from "../../lib/cron/run-outcome";

const OLD_KEY = process.env.RESEND_API_KEY;
beforeAll(() => {
  process.env.RESEND_API_KEY = "re_db_tier_fake";
});
afterAll(() => {
  if (OLD_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = OLD_KEY;
});
beforeEach(() => void mockInlineSend.mockReset());

const unavailable = {
  data: null,
  error: { name: "service_unavailable", statusCode: 503, message: "down" },
  headers: null,
};

function envelope(to: string): RenderedEmail {
  return {
    from: "Familiarise <notifications@mail.familiarise.test>",
    to,
    subject: "Your session starts in an hour",
    html: "<p>See you soon</p>",
    text: "See you soon",
  };
}

const stored = (id: string) =>
  prisma.emailOutbox.findUniqueOrThrow({
    where: { id },
    select: { status: true, headers: true, tags: true },
  });

/** Stages and attempts `message` once, inline, then relays its row once it is due. */
async function inlineThenRelay(message: RenderedEmail, emailType: string) {
  mockInlineSend.mockResolvedValueOnce(unavailable);
  const staged = await stage(message, emailType);
  if (!staged) throw new Error("not staged");
  await attempt(staged, message, emailType, { budgetMs: 3_000 });
  await prisma.emailOutbox.updateMany({
    where: { id: staged.id },
    data: { nextRetryAt: new Date(Date.now() - 1_000) },
  });
  const send = vi.fn().mockResolvedValue({
    data: { id: `re-${randomUUID()}` },
    error: null,
    headers: null,
  });
  const resend: RelaySender = { emails: { send }, batch: { send: vi.fn() } };
  const { store } = scopedRelayStore(message.to);
  const result = await runEmailRetryTick({ prisma: store, resend });
  expect(result.sent).toBe(1);
  const [inlineRequest, inlineOptions] = mockInlineSend.mock.calls[0];
  const [request, options] = send.mock.calls[0];
  expect(JSON.stringify(request)).toBe(JSON.stringify(inlineRequest));
  expect(options.idempotencyKey).toBe(inlineOptions.idempotencyKey);
  return { id: staged.id, request };
}

const environment = { name: "environment", value: jobEnvironment() };

describe("the stored request", () => {
  it("is written in the caller's transaction as JSON, and goes with it on a rollback", async () => {
    const to = `tx@${randomUUID()}.stored.test`;
    const headers = { "X-Entity-Ref-ID": "ref-1", "List-Id": "bookings" };
    const tags = [{ name: "env", value: "production" }];
    const staged = await prisma.$transaction((tx) =>
      stage({ ...envelope(to), headers, tags }, "APPOINTMENT_REMINDER", {
        tx,
      }),
    );
    expect(await stored(staged!.id)).toEqual({
      status: "PENDING",
      headers,
      tags: [...tags, environment],
    });

    let rolledBack: string | undefined;
    await expect(
      prisma.$transaction(async (tx) => {
        rolledBack = (await stage(envelope(to), "APPOINTMENT_REMINDER", { tx }))
          ?.id;
        throw new Error("the business write failed");
      }),
    ).rejects.toThrow("the business write failed");
    expect(rolledBack).toBeDefined();
    expect(
      await prisma.emailOutbox.findUnique({ where: { id: rolledBack! } }),
    ).toBeNull();
  });

  it("comes back from Postgres as the same bytes the inline attempt sent, whatever order its headers were given in", async () => {
    const to = `order@${randomUUID()}.stored.test`;
    const message = {
      ...envelope(to),
      headers: { "X-Entity-Ref-ID": "ref-2", "List-Id": "bookings" },
      tags: [{ name: "env", value: "production" }],
    };

    const { request } = await inlineThenRelay(message, "APPOINTMENT_REMINDER");

    expect(request).toMatchObject({
      headers: message.headers,
      tags: [...message.tags, environment],
    });
  });

  it("relays an organisation-funded learner's optional reminder with the headers its inline attempt carried", async () => {
    const { userId } = await seedUser("USER", "organisation-funded learner");
    const to = `${userId}@db-tier.example.invalid`;
    const headers = listUnsubscribeHeaders(
      buildEmailUnsubscribeUrl(userId, "APPOINTMENTS"),
    );

    const { id } = await inlineThenRelay(
      {
        ...envelope(to),
        headers,
        deliveryPolicy: { userId, category: "APPOINTMENTS" },
      },
      "APPOINTMENT_REMINDER",
    );

    expect(await stored(id)).toEqual({
      status: "SENT",
      headers,
      tags: [environment],
    });
  });

  it("relays a co-presenter's required notice with no headers", async () => {
    const { userId } = await seedUser("USER", "co-presenter");
    const to = `${userId}@db-tier.example.invalid`;

    const { id, request } = await inlineThenRelay(
      { ...envelope(to), deliveryPolicy: { userId, category: null } },
      "collaborator_accepted",
    );

    expect(request).not.toHaveProperty("headers");
    expect(await stored(id)).toEqual({
      status: "SENT",
      headers: null,
      tags: [environment],
    });
  });
});

it("a notice that waited over three days is dropped instead of sent late", async () => {
  const domain = `${randomUUID()}.stored.test`;
  const to = (name: string) => `${name}@${domain}`;
  const day = 24 * 60 * 60_000;
  for (const [name, type] of [
    ["review", "REVIEW_REQUEST"],
    ["ending", "MENTORSHIP_ENDING"],
    ["receipt", "REFUND_PROCESSED"],
  ]) {
    await stage(envelope(to(name)), type);
  }
  await prisma.emailOutbox.updateMany({
    where: { recipient: { endsWith: domain } },
    data: {
      createdAt: new Date(Date.now() - 4 * day),
      nextRetryAt: new Date(Date.now() - 1_000),
    },
  });
  const send = vi.fn().mockResolvedValue({
    data: { id: `re-${randomUUID()}` },
    error: null,
    headers: null,
  });
  await runEmailRetryTick({
    prisma: scopedRelayStore(domain).store,
    resend: { emails: { send }, batch: { send: vi.fn() } },
  });
  expect(send.mock.calls.map(([request]) => request.to)).toEqual([
    to("receipt"),
  ]);
});
