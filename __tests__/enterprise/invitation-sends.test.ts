/**
 * @jest-environment node
 */

/**
 * The time budget every invitation route shares: an entry (issue, then its
 * email) starts only in the first 20 s of a request, and the answer goes by
 * 24 s even while one entry is still in flight, so the edge (about 26 s
 * without a first byte) never abandons it. Fake clock throughout.
 */

const mockAttemptOne = jest.fn();
const mockReadStop = jest.fn();
const mockAttemptTrigger = jest.fn();
const mockAddFailures = jest.fn();
const mockFlush = jest.fn();

jest.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@/lib/email/send-to-recipients", () => ({
  attemptOne: (...a: unknown[]) => mockAttemptOne(...a),
}));
jest.mock("@/lib/email/sending-stop", () => ({
  readSendingStop: (...a: unknown[]) => mockReadStop(...a),
}));
jest.mock("@/lib/email/send-report", () => ({
  createRunReport: () => ({ addFailures: mockAddFailures, flush: mockFlush }),
}));
jest.mock("@/lib/novu", () => ({
  attemptTrigger: (...a: unknown[]) => mockAttemptTrigger(...a),
}));

import type { StagedTrigger } from "@/lib/novu";
import {
  ANSWER_BY_MS,
  SEND_WINDOW_MS,
  issueAndSendWithinWindow,
  type IssueOutcome,
} from "@/lib/enterprise/invitation-sends";

const ENTRY_MS = 1_500;
const items = Array.from({ length: 200 }, (_, i) => `p${i}@acme.test`);
const staged = (key: string) => ({
  emailType: "ORG_INVITATION",
  staged: { id: `row-${key}`, idempotencyKey: `k-${key}` },
  message: { from: "f", to: key, subject: "s", html: "h" },
});
const issued = (key: string): IssueOutcome => ({
  kind: "issued",
  invitationId: `inv-${key}`,
  staged: staged(key),
  newLink: true,
  expiresAt: new Date("2027-01-05T00:00:00Z"),
  emailLimit: null,
  bells: [],
});

/** An issue that takes 1.5 s of the request's clock. */
function timedIssue(outcome: (key: string) => IssueOutcome = issued) {
  return jest.fn(async (key: string) => {
    jest.setSystemTime(Date.now() + ENTRY_MS);
    return outcome(key);
  });
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date("2026-12-21T08:30:00Z") });
  jest.clearAllMocks();
  mockAttemptOne.mockResolvedValue({ sent: true, stoppedBy: null });
});
afterEach(() => jest.useRealTimers());

describe("issueAndSendWithinWindow", () => {
  it("starts no entry after 20 s and lists every entry it did not start as not reached", async () => {
    const issue = timedIssue();
    const startedAt = Date.now();

    const answer = await issueAndSendWithinWindow({
      items,
      keyOf: (key) => key,
      issue,
      startedAt,
      op: "test",
    });

    const started = Math.ceil(SEND_WINDOW_MS / ENTRY_MS);
    expect(issue).toHaveBeenCalledTimes(started);
    expect(answer.entries.map((e) => e.key)).toEqual(items.slice(0, started));
    expect(answer.entries.every((e) => e.delivery === "sent")).toBe(true);
    expect(answer.notReached).toEqual(items.slice(started));
    expect(answer.inFlight).toEqual([]);
    // The last entry started before the window closed.
    expect(Date.now() - startedAt).toBeLessThan(SEND_WINDOW_MS + ENTRY_MS);
    expect(mockFlush).toHaveBeenCalledTimes(1);
  });

  it("answers by 24 s while an entry is still in flight, and finishes that entry after the answer", async () => {
    let release: (outcome: IssueOutcome) => void = () => undefined;
    const issue = jest.fn(async (key: string) =>
      key === items[1]
        ? new Promise<IssueOutcome>((resolve) => {
            release = resolve;
          })
        : issued(key),
    );
    const startedAt = Date.now();

    const pending = issueAndSendWithinWindow({
      items,
      keyOf: (key) => key,
      issue,
      startedAt,
      op: "test",
    });
    await jest.advanceTimersByTimeAsync(ANSWER_BY_MS - 1);
    let answered = false;
    void pending.then(() => {
      answered = true;
    });
    await Promise.resolve();
    expect(answered).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    const answer = await pending;

    expect(Date.now() - startedAt).toBe(ANSWER_BY_MS);
    expect(answer.entries.map((e) => e.key)).toEqual([items[0]]);
    expect(answer.inFlight).toEqual([items[1]]);
    expect(answer.notReached).toEqual(items.slice(2));
    expect(mockAttemptOne).toHaveBeenCalledTimes(1);

    release(issued(items[1]));
    await jest.advanceTimersByTimeAsync(0);
    // The in-flight entry's email is still attempted; nothing new starts.
    expect(mockAttemptOne).toHaveBeenCalledTimes(2);
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it("stops at a sending stop: that entry's email is not sent and the rest are not reached", async () => {
    const until = new Date("2026-12-22T00:00:00Z");
    mockAttemptOne
      .mockResolvedValueOnce({ sent: true, stoppedBy: null })
      .mockResolvedValueOnce({ sent: false, stoppedBy: "sending is stopped" });
    mockReadStop.mockResolvedValue({ reason: "DAILY_QUOTA", until });

    const answer = await issueAndSendWithinWindow({
      items,
      keyOf: (key) => key,
      issue: timedIssue(),
      startedAt: Date.now(),
      op: "test",
    });

    expect(answer.entries.map((e) => e.delivery)).toEqual(["sent", "not_sent"]);
    expect(answer.notReached).toEqual(items.slice(2));
    expect(answer.sendingStop).toEqual({
      reason: "DAILY_QUOTA",
      until: until.toISOString(),
    });
  });

  it("records an entry over the daily limit as not sent and goes on issuing", async () => {
    const freesAt = new Date("2026-12-22T06:00:00Z");
    const issue = timedIssue((key) =>
      key === items[0]
        ? issued(key)
        : { ...issued(key), staged: null, emailLimit: { freesAt } },
    );

    const answer = await issueAndSendWithinWindow({
      items: items.slice(0, 3),
      keyOf: (key) => key,
      issue,
      startedAt: Date.now(),
      op: "test",
    });

    expect(answer.entries.map((e) => e.delivery)).toEqual([
      "sent",
      "daily_limit",
      "daily_limit",
    ]);
    expect(mockAttemptOne).toHaveBeenCalledTimes(1);
    expect(answer.dailyLimit).toEqual({ freesAt: freesAt.toISOString() });
    expect(answer.notReached).toEqual([]);
  });

  it("stops when a re-send is refused by the daily limit", async () => {
    const issue = timedIssue((key) =>
      key === items[0] ? issued(key) : { kind: "limit", freesAt: null },
    );

    const answer = await issueAndSendWithinWindow({
      items: items.slice(0, 5),
      keyOf: (key) => key,
      issue,
      startedAt: Date.now(),
      op: "test",
    });

    expect(issue).toHaveBeenCalledTimes(2);
    expect(answer.entries.map((e) => e.key)).toEqual([items[0]]);
    expect(answer.notReached).toEqual(items.slice(1, 5));
    expect(answer.dailyLimit).toEqual({ freesAt: null });
  });

  it("reports the call's send failures once, and attempts the bells after the answer", async () => {
    mockAttemptOne.mockImplementation(
      async (_entry: unknown, _budget: number, failures: unknown[]) => {
        failures.push({ kind: "transient", message: "503" });
        return { sent: false, stoppedBy: null };
      },
    );
    const bell: StagedTrigger = {
      id: "b1",
      workflowId: "org-invite-sent",
      kind: "SINGLE",
      recipients: ["u1"],
      payload: {},
      transactionId: "t1",
      attempts: 0,
      status: "PENDING",
      notBeforeAt: null,
    };
    const issue = timedIssue((key) => ({ ...issued(key), bells: [bell] }));

    await issueAndSendWithinWindow({
      items: items.slice(0, 2),
      keyOf: (key) => key,
      issue,
      startedAt: Date.now(),
      op: "test",
    });
    await jest.advanceTimersByTimeAsync(0);

    expect(mockAddFailures).toHaveBeenCalledTimes(1);
    expect(mockAddFailures.mock.calls[0][1]).toHaveLength(2);
    expect(mockFlush).toHaveBeenCalledTimes(1);
    expect(mockAttemptTrigger).toHaveBeenCalledTimes(2);
  });
});
