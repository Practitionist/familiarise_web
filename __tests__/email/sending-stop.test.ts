/**
 * @jest-environment node
 */
import {
  credentialMailBlocked,
  endSendingStop,
  passSendingGate,
  recordSendingStop,
  stopDeadline,
  TRIAL_LEASE_MS,
} from "@/lib/email/sending-stop";
import { sendingStoppedMessage } from "@/lib/email/sending-stop-copy";
import {
  dailyStop,
  fakeStopStore,
  STOP_UNTIL,
} from "../fixtures/sending-stop-store";

const at = (iso: string) => new Date(iso);

describe("stopDeadline", () => {
  it("stops a daily quota until 00:00 UTC, a monthly one for an hour, a rate limit for Retry-After or five minutes", () => {
    const now = at("2026-12-31T18:45:00Z");
    expect(stopDeadline("quota_daily", now, null)).toEqual({
      reason: "DAILY_QUOTA",
      until: at("2027-01-01T00:00:00Z"),
    });
    expect(stopDeadline("quota_monthly", now, null).until).toEqual(
      at("2026-12-31T19:45:00Z"),
    );
    expect(stopDeadline("rate_limited", now, 2_000)).toEqual({
      reason: "RATE_LIMIT",
      until: at("2026-12-31T18:45:02Z"),
    });
    expect(stopDeadline("unknown_rate_limit", now, null).until).toEqual(
      at("2026-12-31T18:50:00Z"),
    );
  });
});

describe("passSendingGate", () => {
  it("lets every send through with no stop, none before the deadline, and exactly one trial after it", async () => {
    expect(await passSendingGate(fakeStopStore(), STOP_UNTIL)).toEqual({
      open: true,
      trialUntil: null,
    });

    const store = fakeStopStore(dailyStop());
    const before = await passSendingGate(
      store,
      new Date(STOP_UNTIL.getTime() - 1),
    );
    expect(before).toMatchObject({ open: false, stop: { until: STOP_UNTIL } });

    const after = new Date(STOP_UNTIL.getTime() + 1_000);
    const [first, second] = await Promise.all([
      passSendingGate(store, after),
      passSendingGate(store, after),
    ]);
    const trialUntil = new Date(after.getTime() + TRIAL_LEASE_MS);
    expect([first, second]).toEqual([
      { open: true, trialUntil },
      expect.objectContaining({ open: false }),
    ]);

    await endSendingStop(store, new Date(trialUntil.getTime() + 1));
    expect(store.current()).not.toBeNull();
    await endSendingStop(store, trialUntil);
    expect(store.current()).toBeNull();
  });
});

describe("recordSendingStop", () => {
  it("starts a stop once and never shortens a later deadline", async () => {
    const store = fakeStopStore();
    const daily = dailyStop();
    expect(await recordSendingStop(store, daily)).toEqual({
      started: true,
      stop: daily,
    });
    const rate = {
      reason: "RATE_LIMIT" as const,
      refusal: "rate_limit_exceeded: slow down",
      refusedAt: daily.refusedAt,
      until: new Date(daily.refusedAt.getTime() + 300_000),
    };
    expect(await recordSendingStop(store, rate)).toEqual({
      started: false,
      stop: daily,
    });
  });
});

describe("credential mail while sending is stopped", () => {
  const now = at("2026-06-16T18:00:00Z");
  const rateFor = (ms: number) => ({
    ...dailyStop(new Date(now.getTime() + ms)),
    reason: "RATE_LIMIT" as const,
  });

  it("refuses for a quota or a long rate-limit pause, and not for a short pause or an ended stop", () => {
    expect(credentialMailBlocked(dailyStop(), now)).toBe(true);
    expect(credentialMailBlocked(rateFor(5 * 60_000), now)).toBe(true);
    expect(credentialMailBlocked(rateFor(30_000), now)).toBe(false);
    expect(credentialMailBlocked(dailyStop(now), now)).toBe(false);
    expect(credentialMailBlocked(null, now)).toBe(false);
  });

  it("names the time for a daily stop and says later otherwise", () => {
    const format = (d: Date) => d.toISOString();
    expect(
      sendingStoppedMessage(
        { reason: "DAILY_QUOTA", until: STOP_UNTIL.toISOString() },
        format,
      ),
    ).toBe(
      "We can't send email right now. Please try again after 2026-06-17T00:00:00.000Z.",
    );
    expect(
      sendingStoppedMessage(
        { reason: "MONTHLY_QUOTA", until: STOP_UNTIL.toISOString() },
        format,
      ),
    ).toBe("We can't send email right now. Please try again later.");
  });
});
