/**
 * Newsletter campaigns on real Postgres, with the provider stubbed:
 *  - one recipient row per member and campaign (the unique key), claimed
 *    QUEUED -> STAGED by compare-and-set, with one outbox row keyed by its id;
 *  - a warm-up then a full send of one message mails each member once;
 *  - a lost send outcome and a re-run never stage or key a second message;
 *  - consent is read at send time, in the job and in the relay's retry;
 *  - the pre-launch hold and the signup cooldown hold on real rows;
 *  - a quota refusal stops the campaign until the deadline and is reported once;
 *  - a send held past the provider's replay window is recorded as unconfirmed;
 *  - a relay that runs out of time still leaves the campaign its turn.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";

import type { CreateEmailOptions, CreateEmailRequestOptions } from "resend";

const mockSend = vi.hoisted(() => vi.fn());
const mockConfirmSend = vi.hoisted(() => vi.fn());
const mockCaptureMessage = vi.hoisted(() => vi.fn());

vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));
vi.mock("@sentry/nextjs", async () => ({
  ...(await vi.importActual<typeof import("@sentry/core")>("@sentry/core")),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(function () {
    return {
      emails: { send: (...args: unknown[]) => mockSend(...args) },
    };
  }),
}));
/** Runs right after a campaign message is staged, before its transaction commits. */
const mockAfterStage: { hook: ((to: string) => Promise<void>) | null } =
  vi.hoisted(() => ({
    hook: null,
  }));
vi.mock("../../lib/email/deliver", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/email/deliver")
  >("../../lib/email/deliver");
  return {
    ...actual,
    stage: async (...args: Parameters<typeof actual.stage>) => {
      const staged = await actual.stage(...args);
      await mockAfterStage.hook?.(args[0].to);
      return staged;
    },
  };
});
vi.mock("../../lib/email", async () => ({
  ...(await vi.importActual<typeof import("../../lib/email")>(
    "../../lib/email",
  )),
  sendNewsletterConfirmEmail: (...args: unknown[]) => mockConfirmSend(...args),
}));

import prisma from "../../lib/prisma";
import {
  retryFailedEmails,
  runEmailRetryTick,
  type FailedEmailStore,
} from "../../jobs/email/retry-failed-emails";
import { HELD_PRE_LAUNCH } from "../../lib/email/held";
import { emailReplayRefusal } from "../../lib/email/replay-policy";
import { readSendingStop } from "../../lib/email/sending-stop";
import { recordQuotaUsage } from "../../lib/email/sending-quota";
import { tierReleaseAt } from "../../lib/email/mail-tier";
import { runCampaignTick } from "../../lib/newsletter/campaign-send";
import {
  listRecentCampaigns,
  recordCampaign,
} from "../../lib/newsletter/campaigns";
import { recordNewsletterConsent } from "../../lib/newsletter/consent-link";
import { subscribe, unsubscribe } from "../../lib/newsletter/service";
import { generateUnsubscribeToken } from "../../lib/newsletter/tokens";
import { pruneMessagingRetentionTables } from "../../scripts/cleanup/prune-system-job-executions";

type Sent = [CreateEmailOptions, CreateEmailRequestOptions];

const ACTOR = randomUUID();
const OLD_KEY = process.env.RESEND_API_KEY;
const OLD_MODE = process.env.EMAIL_DELIVERY_MODE;

/** A confirmed member with a live pseudonymous MARKETING_COMMS artifact, tagged for this test only. */
async function subscribed(tag: string, domain = "db-tier.example.invalid") {
  const email = `${randomUUID()}@${domain}`;
  const subjectId = `db-tier-subject-${randomUUID()}`;
  const now = new Date();
  const member = await prisma.newsletterMailingListMember.create({
    data: {
      email,
      status: "SUBSCRIBED",
      confirmedAt: now,
      consentSubjectId: subjectId,
      tags: [tag],
    },
    select: { id: true, email: true, consentSubjectId: true },
  });
  await prisma.$transaction((tx) =>
    recordNewsletterConsent(tx, { email, userId: null, subjectId, now }),
  );
  return member;
}

function record(
  tag: string,
  step: { mode: "warmup" | "all"; limit?: number },
  subject = `Campaign ${tag}`,
) {
  return prisma.$transaction((tx) =>
    recordCampaign(tx, {
      ...step,
      audience: { tags: [tag] },
      subject,
      htmlBody: "<p>News</p>",
      actorUserId: ACTOR,
      now: new Date(),
    }),
  );
}

async function queued(
  tag: string,
  step: { mode: "warmup" | "all"; limit?: number },
) {
  const result = await record(tag, step);
  if (result.outcome !== "QUEUED") throw new Error(result.outcome);
  return result.campaignId;
}

const sendsTo = (email: string) =>
  (mockSend.mock.calls as Sent[]).filter(([payload]) => payload.to === email);

const keysFor = (email: string) =>
  new Set(sendsTo(email).map(([, options]) => options.idempotencyKey));

/** The relay, limited to one campaign's outbox rows so other suites' rows stay out of it. */
function relayFor(campaignId: string, minutesAhead: number) {
  const entityRef = `campaign:${campaignId}`;
  const store: FailedEmailStore = {
    user: prisma.user,
    emailSuppression: prisma.emailSuppression,
    emailSendingStop: prisma.emailSendingStop,
    $queryRaw: prisma.$queryRaw.bind(prisma),
    $transaction: (fn) =>
      prisma.$transaction((tx) =>
        fn({
          $queryRaw: tx.$queryRaw.bind(tx),
          emailOutbox: {
            updateMany: (args) =>
              tx.emailOutbox.updateMany({
                ...args,
                where: { AND: [args.where ?? {}, { entityRef }] },
              }),
          },
          emailBatchOutbox: tx.emailBatchOutbox,
        }),
      ),
    emailOutbox: {
      findMany: (args) =>
        prisma.emailOutbox.findMany({
          ...args,
          where: { AND: [args.where ?? {}, { entityRef }] },
        }),
      updateMany: (args) => prisma.emailOutbox.updateMany(args),
    },
    emailBatchOutbox: {
      findMany: async () => [],
      updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
    },
  };
  return runEmailRetryTick({
    prisma: store,
    resend: {
      emails: { send: (...args) => mockSend(...args) },
      batch: { send: vi.fn() },
    },
    now: () => Date.now() + minutesAhead * 60_000,
  });
}

const recipients = (campaignId: string) =>
  prisma.campaignRecipient.findMany({
    where: { campaignId },
    select: {
      id: true,
      email: true,
      status: true,
      skipReason: true,
      providerMessageId: true,
    },
  });

beforeAll(() => {
  process.env.RESEND_API_KEY = "re_db_tier_fake";
});
afterAll(async () => {
  if (OLD_KEY === undefined) delete process.env.RESEND_API_KEY;
  else process.env.RESEND_API_KEY = OLD_KEY;
  // One provider account: no stop is left for a later suite.
  await prisma.emailSendingStop.deleteMany();
});
beforeEach(async () => {
  // One provider account: a stop another case left would stop these campaigns too.
  await prisma.emailSendingStop.deleteMany();
  mockCaptureMessage.mockReset();
  mockAfterStage.hook = null;
  mockSend.mockReset();
  mockSend.mockImplementation(async function () {
    return {
      data: { id: `re_${randomUUID()}` },
      error: null,
    };
  });
  mockConfirmSend.mockReset();
  mockConfirmSend.mockResolvedValue({ success: true, staged: true });
});
afterEach(() => {
  process.env.EMAIL_DELIVERY_MODE = OLD_MODE;
});

describe("the recipient key and the claim", () => {
  it("refuses a second row for one member in one campaign", async () => {
    const tag = randomUUID();
    const member = await subscribed(tag);
    const campaignId = await queued(tag, { mode: "all" });

    await expect(
      prisma.campaignRecipient.create({
        data: { campaignId, memberId: member.id, email: member.email },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("makes no provider call once the run's lease is lost after staging, and leaves the row to the relay", async () => {
    const tag = randomUUID();
    const member = await subscribed(tag);
    const campaignId = await queued(tag, { mode: "all" });
    const lease = new AbortController();
    // Another case's campaign may be due first: the lease is lost at this member's staging.
    mockAfterStage.hook = async (to) => {
      if (to === member.email) lease.abort();
    };

    await runCampaignTick({ signal: lease.signal });

    expect(sendsTo(member.email)).toHaveLength(0);
    expect(await recipients(campaignId)).toEqual([
      expect.objectContaining({ status: "STAGED" }),
    ]);
    // Closed so a later case's run does not send it.
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: "FINISHED", finishedAt: new Date() },
    });
  });

  it("lets two overlapping runs stage and send each recipient once", async () => {
    const tag = randomUUID();
    const members = await Promise.all([1, 2, 3].map(() => subscribed(tag)));
    const campaignId = await queued(tag, { mode: "all" });

    await Promise.all([runCampaignTick(), runCampaignTick()]);

    for (const member of members) {
      expect(sendsTo(member.email)).toHaveLength(1);
    }
    const rows = await recipients(campaignId);
    expect(
      await prisma.emailOutbox.count({
        where: { id: { in: rows.map((row) => row.id) } },
      }),
    ).toBe(3);
  });
});

describe("one message per member", () => {
  it("mails the warm-up group once across the warm-up and the full send", async () => {
    const tag = randomUUID();
    const members = await Promise.all([1, 2, 3].map(() => subscribed(tag)));

    const warmup = await queued(tag, { mode: "warmup", limit: 1 });
    await runCampaignTick();
    const full = await record(tag, { mode: "all" });
    await runCampaignTick();

    expect(full).toMatchObject({ campaignId: warmup, queued: 2 });
    for (const member of members) {
      expect(sendsTo(member.email)).toHaveLength(1);
    }
    expect(await recipients(warmup)).toEqual(
      expect.arrayContaining(
        members.map((member) =>
          expect.objectContaining({
            email: member.email,
            status: "SENT",
            providerMessageId: expect.stringMatching(/^re_/),
          }),
        ),
      ),
    );
    expect(
      await prisma.campaign.findUniqueOrThrow({
        where: { id: warmup },
        select: { status: true },
      }),
    ).toEqual({ status: "FINISHED" });
  });

  it("keeps one outbox row and one key per member across a lost outcome and a re-run", async () => {
    const tag = randomUUID();
    const [lost, sent] = await Promise.all([subscribed(tag), subscribed(tag)]);
    mockSend.mockImplementation(async (payload: CreateEmailOptions) => {
      if (payload.to === lost.email && sendsTo(lost.email).length === 1) {
        throw new DOMException("no answer in time", "TimeoutError");
      }
      return { data: { id: `re_${randomUUID()}` }, error: null };
    });
    const campaignId = await queued(tag, { mode: "all" });

    await runCampaignTick();
    await runCampaignTick();
    expect(sendsTo(lost.email)).toHaveLength(1);
    await relayFor(campaignId, 2);
    await runCampaignTick();

    // The relay's retry reuses the inline attempt's key, so the provider sends it once.
    expect(sendsTo(lost.email)).toHaveLength(2);
    expect(keysFor(lost.email).size).toBe(1);
    expect(sendsTo(sent.email)).toHaveLength(1);
    const rows = await recipients(campaignId);
    expect(
      await prisma.emailOutbox.findMany({
        where: { entityRef: `campaign:${campaignId}` },
        select: { id: true, status: true },
        orderBy: { id: "asc" },
      }),
    ).toEqual(
      rows
        .map((row) => ({ id: row.id, status: "SENT" }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(rows.every((row) => row.status === "SENT")).toBe(true);
  });
});

describe("consent at send time", () => {
  it("skips a member who unsubscribed after the campaign was queued", async () => {
    const tag = randomUUID();
    const [leaving, staying] = await Promise.all([
      subscribed(tag),
      subscribed(tag),
    ]);
    const campaignId = await queued(tag, { mode: "all" });

    await unsubscribe({
      email: leaving.email,
      token: generateUnsubscribeToken(leaving.email),
    });
    await runCampaignTick();

    expect(sendsTo(leaving.email)).toHaveLength(0);
    expect(sendsTo(staying.email)).toHaveLength(1);
    expect(await recipients(campaignId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          email: leaving.email,
          status: "SKIPPED",
          skipReason: "not_subscribed:UNSUBSCRIBED",
        }),
      ]),
    );
  });

  it("skips a member who unsubscribes while the run is sending to the one before", async () => {
    const tag = randomUUID();
    const members = await Promise.all([subscribed(tag), subscribed(tag)]);
    const campaignId = await queued(tag, { mode: "all" });
    const [first, second] = (await recipients(campaignId)).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    mockSend.mockImplementation(async (payload: CreateEmailOptions) => {
      if (payload.to === first.email) {
        await unsubscribe({
          email: second.email,
          token: generateUnsubscribeToken(second.email),
        });
      }
      return { data: { id: `re_${randomUUID()}` }, error: null };
    });

    await runCampaignTick();

    expect(members.map((m) => sendsTo(m.email).length).sort()).toEqual([0, 1]);
    expect(sendsTo(second.email)).toHaveLength(0);
    expect(await recipients(campaignId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: second.id,
          status: "SKIPPED",
          skipReason: "not_subscribed:UNSUBSCRIBED",
        }),
      ]),
    );
  });

  it("does not send inline once a consent withdrawal commits after staging", async () => {
    const tag = randomUUID();
    const [leaving, staying] = await Promise.all([
      subscribed(tag),
      subscribed(tag),
    ]);
    const campaignId = await queued(tag, { mode: "all" });
    // Committed on its own connection while the staging transaction is still open.
    mockAfterStage.hook = async (to) => {
      if (to !== leaving.email) return;
      await prisma.consentArtifact.updateMany({
        where: { subjectPseudonymousId: leaving.consentSubjectId },
        data: { withdrawnAt: new Date() },
      });
    };

    await runCampaignTick();

    expect(sendsTo(leaving.email)).toHaveLength(0);
    expect(sendsTo(staying.email)).toHaveLength(1);
    expect(await recipients(campaignId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          email: leaving.email,
          status: "SKIPPED",
          skipReason: "policy:newsletter_consent_withdrawn",
        }),
      ]),
    );
  });

  it("refuses the relay's retry once the member has withdrawn", async () => {
    const tag = randomUUID();
    const member = await subscribed(tag);
    mockSend.mockResolvedValueOnce({
      data: null,
      error: { name: "application_error", message: "upstream 500" },
    });
    const campaignId = await queued(tag, { mode: "all" });

    await runCampaignTick();
    await unsubscribe({
      email: member.email,
      token: generateUnsubscribeToken(member.email),
    });
    await relayFor(campaignId, 2);
    await runCampaignTick();

    expect(sendsTo(member.email)).toHaveLength(1);
    expect(await recipients(campaignId)).toEqual([
      expect.objectContaining({
        status: "SKIPPED",
        skipReason: "policy:newsletter_consent_withdrawn",
      }),
    ]);
  });

  it("holds a recipient outside the pre-launch allowlist at send time and sends the rest", async () => {
    const tag = randomUUID();
    const [outside, own] = await Promise.all([
      subscribed(tag),
      subscribed(tag, "familiarisenow.com"),
    ]);
    const campaignId = await queued(tag, { mode: "all" });

    process.env.EMAIL_DELIVERY_MODE = "allowlist";
    await runCampaignTick();

    expect(sendsTo(outside.email)).toHaveLength(0);
    expect(sendsTo(own.email)).toHaveLength(1);
    expect(await recipients(campaignId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          email: outside.email,
          status: "SKIPPED",
          skipReason: HELD_PRE_LAUNCH,
        }),
      ]),
    );
  });
});

describe("the signup cooldown", () => {
  it("keeps the claim while a confirmation waits in the outbox for the relay", async () => {
    const email = `${randomUUID()}@db-tier.example.invalid`;
    // The inline attempt timed out: the row is staged and the relay will send it.
    mockConfirmSend.mockImplementationOnce(async () => {
      await prisma.emailOutbox.create({
        data: {
          recipient: email,
          subject: "Confirm your subscription",
          htmlBody: "<p>Confirm</p>",
          emailType: "NEWSLETTER_CONFIRM",
          entityRef: `newsletter:${email}`,
          nextRetryAt: new Date(Date.now() + 60_000),
        },
      });
      return { success: false, staged: true, error: new Error("timed out") };
    });

    await subscribe({ email });
    await subscribe({ email });

    expect(mockConfirmSend).toHaveBeenCalledTimes(1);
  });

  it("sends one confirmation when the first signups for an address arrive together", async () => {
    const email = `${randomUUID()}@db-tier.example.invalid`;

    await Promise.all([1, 2, 3].map(() => subscribe({ email })));

    expect(mockConfirmSend).toHaveBeenCalledTimes(1);
  });

  it("sends one confirmation for repeat signups, and another once a failed send frees it", async () => {
    const email = `${randomUUID()}@db-tier.example.invalid`;

    await subscribe({ email });
    await subscribe({ email });
    expect(mockConfirmSend).toHaveBeenCalledTimes(1);

    const failing = `${randomUUID()}@db-tier.example.invalid`;
    mockConfirmSend.mockResolvedValueOnce({ success: false, error: "down" });
    await subscribe({ email: failing });
    await subscribe({ email: failing });
    expect(
      mockConfirmSend.mock.calls.filter(([args]) => args.email === failing),
    ).toHaveLength(2);
  });
});

describe("outbox retention", () => {
  it("keeps a campaign send's outbox row until its recipient has copied the outcome", async () => {
    const tag = randomUUID();
    const member = await subscribed(tag);
    const campaignId = await queued(tag, { mode: "all" });
    const [recipient] = await recipients(campaignId);
    // A send that settled 40 days ago while the campaign step never reached it.
    await prisma.campaignRecipient.update({
      where: { id: recipient.id },
      data: { status: "STAGED" },
    });
    await prisma.emailOutbox.create({
      data: {
        id: recipient.id,
        recipient: member.email,
        subject: "News",
        htmlBody: "<p>News</p>",
        emailType: "NEWSLETTER_BROADCAST",
        entityRef: `campaign:${campaignId}`,
        status: "SENT",
        sentAt: new Date(Date.now() - 40 * 86_400_000),
        resendId: "re_settled_long_ago",
      },
    });
    const outboxRow = () =>
      prisma.emailOutbox.count({ where: { id: recipient.id } });

    await pruneMessagingRetentionTables(new Date());
    expect(await outboxRow()).toBe(1);

    await runCampaignTick();
    await pruneMessagingRetentionTables(new Date());

    expect(await outboxRow()).toBe(0);
    expect(await recipients(campaignId)).toEqual([
      expect.objectContaining({
        status: "SENT",
        providerMessageId: "re_settled_long_ago",
      }),
    ]);
  });
});

describe("the sending quota", () => {
  const refusal = (name: string, statusCode: number) => ({
    data: null,
    error: { name, statusCode, message: `${name} refused` },
    headers: null,
  });
  const nextMidnight = (at: Date) =>
    new Date(
      Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1),
    );
  const outbox = (campaignId: string) =>
    prisma.emailOutbox.findMany({
      where: { entityRef: `campaign:${campaignId}` },
      select: {
        status: true,
        attempts: true,
        nextRetryAt: true,
        lastError: true,
      },
    });
  const campaignStatus = async (id: string) =>
    (
      await prisma.campaign.findUniqueOrThrow({
        where: { id },
        select: { status: true },
      })
    ).status;
  const statuses = async (campaignId: string) =>
    (await recipients(campaignId)).map((row) => row.status).sort();

  it("stops the campaign at an inline refusal, sends nothing before the deadline, then mails each member once", async () => {
    const tag = randomUUID();
    const members = await Promise.all([1, 2, 3].map(() => subscribed(tag)));
    const campaignId = await queued(tag, { mode: "all" });
    mockSend.mockResolvedValue(refusal("daily_quota_exceeded", 429));
    const reset = nextMidnight(new Date());

    await runCampaignTick();
    await runCampaignTick();

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await statuses(campaignId)).toEqual(["QUEUED", "QUEUED", "STAGED"]);
    expect(await outbox(campaignId)).toEqual([
      expect.objectContaining({
        status: "RETRY",
        attempts: 0,
        // Campaign mail is the last tier to go again once the window reopens.
        nextRetryAt: tierReleaseAt("CAMPAIGN", reset),
        lastError: expect.stringMatching(/^stopped:daily_quota: /),
      }),
    ]);
    expect(await readSendingStop(prisma)).toMatchObject({ until: reset });
    expect(await campaignStatus(campaignId)).toBe("SENDING");
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-quota", "daily"],
    });

    mockSend.mockResolvedValue({
      data: { id: `re_${randomUUID()}` },
      error: null,
    });
    // The relay's trial past the deadline ends the stop and sends the held row first.
    // The call's last check reads the database clock, so the deadline is moved into its past.
    await prisma.emailSendingStop.update({
      where: { provider: "resend" },
      data: { until: new Date(Date.now() - 60_000) },
    });
    await relayFor(campaignId, (reset.getTime() - Date.now()) / 60_000 + 1);
    expect(await readSendingStop(prisma)).toBeNull();
    // Mail the relay could not reach yet still goes before the campaign resumes.
    await runCampaignTick({ heldMailLeft: true });
    expect(mockSend).toHaveBeenCalledTimes(2);
    await runCampaignTick();

    for (const member of members) {
      expect(keysFor(member.email).size).toBe(1);
    }
    expect(mockSend).toHaveBeenCalledTimes(4);
    expect(await statuses(campaignId)).toEqual(["SENT", "SENT", "SENT"]);
    expect(await campaignStatus(campaignId)).toBe("FINISHED");
  });

  it("claims nobody while campaigns are past their half of the day's quota, and sends once a read shows room", async () => {
    const tag = randomUUID();
    const members = await Promise.all([1, 2, 3].map(() => subscribed(tag)));
    const campaignId = await queued(tag, { mode: "all" });
    const quota = (dailyLimit: number) =>
      recordQuotaUsage(
        prisma,
        {
          read: true,
          daily: {
            used: 50,
            limit: dailyLimit,
            resetsAt: nextMidnight(new Date()),
          },
          monthly: { used: 50, limit: 3_000, resetsAt: null },
        },
        new Date(),
      );
    await quota(100);

    const held = await runCampaignTick();

    expect(held.reserved).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
    expect(await statuses(campaignId)).toEqual(["QUEUED", "QUEUED", "QUEUED"]);

    await quota(1_000);
    const sent = await runCampaignTick();

    expect(sent.reserved).toBe(false);
    for (const member of members) {
      expect(sendsTo(member.email)).toHaveLength(1);
    }
    expect(await statuses(campaignId)).toEqual(["SENT", "SENT", "SENT"]);
  });

  it("tries one message an hour when the month's reset is unknown and nothing is staged, and goes on once its answer shows room", async () => {
    const tag = randomUUID();
    await Promise.all([1, 2, 3].map(() => subscribed(tag)));
    const campaignId = await queued(tag, { mode: "all" });
    const month = (at: Date) =>
      recordQuotaUsage(
        prisma,
        {
          read: false,
          monthly: { used: 120 },
          plan: { daily: null, monthly: 200, opsActionId: randomUUID() },
        },
        at,
      );
    const hoursAgo = (hours: number) =>
      new Date(Date.now() - hours * 3_600_000);
    const answer = (monthlyCount: number) =>
      mockSend.mockResolvedValue({
        data: { id: `re_${randomUUID()}` },
        error: null,
        headers: { "x-resend-monthly-quota": String(monthlyCount) },
      });

    await month(new Date());
    answer(4);
    expect((await runCampaignTick()).reserved).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();

    // A known daily limit still holds, however old the month's count is.
    await prisma.emailSendingStop.deleteMany();
    await month(hoursAgo(2));
    await recordQuotaUsage(
      prisma,
      {
        read: false,
        daily: { used: 60, resetsAt: nextMidnight(new Date()) },
        plan: { daily: 100, monthly: 200, opsActionId: randomUUID() },
      },
      hoursAgo(2),
    );
    expect((await runCampaignTick()).reserved).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();

    await prisma.emailSendingStop.deleteMany();
    await month(hoursAgo(2));
    expect((await runCampaignTick()).sent).toBe(3);
    expect(await campaignStatus(campaignId)).toBe("FINISHED");
  });

  it("sends nothing from the campaign step once the relay holds a campaign row", async () => {
    const tag = randomUUID();
    const member = await subscribed(tag);
    await Promise.all([subscribed(tag), subscribed(tag)]);
    const campaignId = await queued(tag, { mode: "all" });
    const [staged] = (await recipients(campaignId)).filter(
      (row) => row.email === member.email,
    );
    // An earlier inline send failed transiently and left the row to the relay.
    await prisma.campaignRecipient.update({
      where: { id: staged.id },
      data: { status: "STAGED" },
    });
    await prisma.emailOutbox.create({
      data: {
        id: staged.id,
        recipient: member.email,
        fromAddress: "Familiarise <newsletter@news.familiarise.test>",
        subject: "News",
        htmlBody: "<p>News</p>",
        emailType: "NEWSLETTER_BROADCAST",
        entityRef: `campaign:${campaignId}`,
        status: "RETRY",
        attempts: 1,
        nextRetryAt: new Date(Date.now() - 60_000),
      },
    });
    mockSend.mockResolvedValue(refusal("monthly_quota_exceeded", 429));

    const relay = await relayFor(campaignId, 0);
    await runCampaignTick();

    expect(relay.stoppedBy).toBe("quota_monthly");
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await statuses(campaignId)).toEqual(["QUEUED", "QUEUED", "STAGED"]);
    expect(await outbox(campaignId)).toEqual([
      expect.objectContaining({ status: "RETRY", attempts: 1 }),
    ]);
    expect(await campaignStatus(campaignId)).toBe("SENDING");

    // Closed so a later case's run, with this stop lifted, does not send it.
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: "FINISHED", finishedAt: new Date() },
    });
  });

  it("records a campaign send that timed out and was held past the replay window as unconfirmed, and never resends it", async () => {
    const tag = randomUUID();
    const member = await subscribed(tag);
    const campaignId = await queued(tag, { mode: "all" });
    const [recipient] = await recipients(campaignId);
    const dayAgo = new Date(Date.now() - 24 * 3_600_000);
    await prisma.campaignRecipient.update({
      where: { id: recipient.id },
      data: { status: "STAGED" },
    });
    await prisma.emailOutbox.create({
      data: {
        id: recipient.id,
        recipient: member.email,
        subject: "News",
        htmlBody: "<p>News</p>",
        emailType: "NEWSLETTER_BROADCAST",
        entityRef: `campaign:${campaignId}`,
        status: "RETRY",
        attempts: 1,
        firstAttemptAt: dayAgo,
        nextRetryAt: new Date(Date.now() - 60_000),
      },
    });

    await relayFor(campaignId, 0);
    await runCampaignTick();

    expect(mockSend).not.toHaveBeenCalled();
    expect(await recipients(campaignId)).toEqual([
      expect.objectContaining({ status: "UNCONFIRMED", skipReason: null }),
    ]);
    expect(await campaignStatus(campaignId)).toBe("FINISHED");
    const [summary] = (await listRecentCampaigns()).filter(
      (campaign) => campaign.id === campaignId,
    );
    expect(summary).toMatchObject({ unconfirmed: 1, failed: 0 });
  });

  it.each(["the campaign's own send", "the relay's retry"])(
    "records a message Resend holds under its key as unconfirmed, finishes the campaign and never sends it again: %s",
    async (sender) => {
      const tag = randomUUID();
      const member = await subscribed(tag);
      const campaignId = await queued(tag, { mode: "all" });
      if (sender === "the relay's retry") {
        mockSend.mockResolvedValueOnce(refusal("internal_server_error", 500));
        await runCampaignTick();
      }
      mockSend.mockResolvedValue(refusal("invalid_idempotent_request", 409));

      await relayFor(campaignId, 5);
      await runCampaignTick();

      expect(await statuses(campaignId)).toEqual(["UNCONFIRMED"]);
      expect(await campaignStatus(campaignId)).toBe("FINISHED");
      const summary = (await listRecentCampaigns()).find(
        (campaign) => campaign.id === campaignId,
      );
      expect(summary).toMatchObject({
        queued: 0,
        sent: 0,
        failed: 0,
        unconfirmed: 1,
        skipped: [],
      });

      // Every door that could send it again: the relay, the job, a repeated broadcast and staff replay.
      const attempts = sendsTo(member.email).length;
      mockSend.mockResolvedValue({ data: { id: "re_again" }, error: null });
      await relayFor(campaignId, 24 * 60);
      await runCampaignTick();
      expect((await record(tag, { mode: "all" })).outcome).toBe(
        "NO_RECIPIENTS",
      );
      await runCampaignTick();
      expect(sendsTo(member.email)).toHaveLength(attempts);
      const row = await prisma.emailOutbox.findFirstOrThrow({
        where: { entityRef: `campaign:${campaignId}` },
      });
      expect(emailReplayRefusal(row, new Date())).toBe("provider_review");
    },
  );

  it("reports a run's terminal refusals once", async () => {
    const tag = randomUUID();
    await Promise.all([1, 2, 3].map(() => subscribed(tag)));
    const campaignId = await queued(tag, { mode: "all" });
    mockSend.mockResolvedValue(refusal("invalid_from_address", 422));

    await runCampaignTick();

    expect(mockSend).toHaveBeenCalledTimes(3);
    expect(await statuses(campaignId)).toEqual(["FAILED", "FAILED", "FAILED"]);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage.mock.calls[0][1]).toMatchObject({
      fingerprint: ["email-send-terminal", "invalid_from_address"],
      extra: { counts: { "terminal:invalid_from_address": 3 } },
    });
  });
});

describe("a relay that runs out of time with a campaign waiting", () => {
  const realNow = Date.now.bind(Date);
  let skewMs = 0;
  /** What one accepted provider call takes on the job's clock. */
  const accept = (ms: number) => {
    skewMs += ms;
    return { data: { id: `re_${randomUUID()}` }, error: null };
  };

  beforeEach(async () => {
    skewMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skewMs);
    // The whole job runs here, so mail and campaigns other cases left are put aside.
    await prisma.emailOutbox.updateMany({
      where: { status: { in: ["PENDING", "RETRY"] } },
      data: { nextRetryAt: new Date(realNow() + 7 * 24 * 3_600_000) },
    });
    await prisma.campaign.updateMany({
      where: { status: "SENDING" },
      data: { status: "FINISHED" },
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("gives the campaign a turn on every busy run, and none once a refusal stops sending", async () => {
    const tag = randomUUID();
    await Promise.all(Array.from({ length: 30 }, () => subscribed(tag)));
    const campaignId = await queued(tag, { mode: "all" });
    const receipts = `busy-${randomUUID()}`;
    await prisma.emailOutbox.createMany({
      data: Array.from({ length: 15 }, (_, index) => ({
        recipient: `${index}@db-tier.example.invalid`,
        fromAddress: "Familiarise <payments@mail.test>",
        subject: "Payment received",
        htmlBody: "<p>Thanks</p>",
        emailType: "PAYMENT_SUCCESS",
        entityRef: receipts,
      })),
    });
    const receiptsDue = () =>
      prisma.emailOutbox.count({
        where: { entityRef: receipts, status: "PENDING" },
      });
    mockSend.mockImplementation(async ({ subject }: { subject: string }) =>
      accept(subject === "Payment received" ? 3_000 : 1_000),
    );

    for (const run of [1, 2, 3]) {
      const result = await retryFailedEmails({ limit: 20 });

      // Three 3 s calls pass the 8 s after which the relay starts no send.
      expect(result.sent).toBe(3);
      expect(await receiptsDue()).toBe(15 - 3 * run);
      expect(result.campaigns.sent).toBeGreaterThan(0);
    }

    mockSend.mockResolvedValue({
      data: null,
      error: { name: "daily_quota_exceeded", statusCode: 429, message: "used" },
      headers: null,
    });
    const stopped = await retryFailedEmails({ limit: 20 });

    expect(stopped).toMatchObject({
      stoppedBy: "quota_daily",
      campaigns: { staged: 0, sent: 0 },
    });
    expect(
      (await recipients(campaignId)).filter((row) => row.status === "QUEUED"),
    ).not.toHaveLength(0);
  });
});
