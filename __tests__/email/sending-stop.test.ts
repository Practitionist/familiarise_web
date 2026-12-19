/**
 * @jest-environment node
 */
import {
  credentialMailBlocked,
  endSendingStop,
  passCredentialGate,
  passSendingGate,
  readSendingStopView,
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
    expect(
      await passSendingGate(fakeStopStore(), STOP_UNTIL, "REQUIRED"),
    ).toEqual({
      open: true,
      trialUntil: null,
    });

    const store = fakeStopStore(dailyStop());
    const before = await passSendingGate(
      store,
      new Date(STOP_UNTIL.getTime() - 1),
      "REQUIRED",
    );
    expect(before).toMatchObject({ open: false, stop: { until: STOP_UNTIL } });

    const after = new Date(STOP_UNTIL.getTime() + 1_000);
    const [first, second] = await Promise.all([
      passSendingGate(store, after, "REQUIRED"),
      passSendingGate(store, after, "REQUIRED"),
    ]);
    const trialUntil = new Date(after.getTime() + TRIAL_LEASE_MS);
    expect([first, second]).toEqual([
      { open: true, trialUntil },
      expect.objectContaining({ open: false }),
    ]);
    // The claim is its own column: the deadline still reads as passed.
    expect(store.current()).toMatchObject({ until: STOP_UNTIL, trialUntil });

    await endSendingStop(store, new Date(trialUntil.getTime() + 1));
    expect(store.current()).not.toBeNull();
    await endSendingStop(store, trialUntil);
    expect(store.current()).toBeNull();
  });
});

describe("passSendingGate with quota reserves", () => {
  const now = at("2026-12-19T12:00:00Z");
  const midnight = at("2026-12-20T00:00:00Z");

  it("holds a tier past its line without claiming anything, lets the tiers above it through, and the stop decides first", async () => {
    const store = fakeStopStore(null, {
      dailyUsed: 95,
      dailyLimit: 100,
      dailyResetsAt: midnight,
    });
    expect(await passSendingGate(store, now, "REQUIRED")).toEqual({
      open: false,
      reserve: {
        tier: "REQUIRED",
        window: "daily",
        used: 95,
        limit: 100,
        until: midnight,
      },
    });
    expect(await passSendingGate(store, now, "SIGN_IN")).toEqual({
      open: true,
      trialUntil: null,
    });
    expect(store.emailSendingStop.updateMany).not.toHaveBeenCalled();

    const stopped = fakeStopStore(dailyStop(midnight), {
      dailyUsed: 100,
      dailyLimit: 100,
      dailyResetsAt: midnight,
    });
    expect(await passSendingGate(stopped, now, "SIGN_IN")).toMatchObject({
      open: false,
      stop: { reason: "DAILY_QUOTA" },
    });
  });

  it("shows System health the quota and the held tiers with no stop, and nothing below the first line", async () => {
    const reader = (used: number) => ({
      ...fakeStopStore(null, {
        dailyUsed: used,
        dailyLimit: 100,
        dailyResetsAt: midnight,
        monthlyUsed: 1_200,
        monthlyLimit: 3_000,
        monthlyResetsAt: at("2027-01-01T00:00:00Z"),
      }),
      emailOutbox: { count: jest.fn().mockResolvedValue(7) },
    });
    expect(await readSendingStopView(reader(49), now)).toBeNull();
    expect(await readSendingStopView(reader(80), now)).toEqual({
      stop: null,
      usage: [
        { window: "daily", used: 80, limit: 100 },
        { window: "monthly", used: 1_200, limit: 3_000 },
      ],
      heldTiers: ["OPTIONAL", "CAMPAIGN"],
      waiting: 7,
    });
  });
});

describe("recordSendingStop", () => {
  const rate = (from: Date) => ({
    reason: "RATE_LIMIT" as const,
    refusal: "rate_limit_exceeded: slow down",
    refusedAt: from,
    until: new Date(from.getTime() + 300_000),
  });

  it("starts a stop once, never shortens a later deadline, and returns the row it wrote", async () => {
    const store = fakeStopStore();
    const daily = dailyStop();
    expect(await recordSendingStop(store, daily)).toEqual({
      alert: true,
      stop: expect.objectContaining(daily),
    });
    expect(await recordSendingStop(store, rate(daily.refusedAt))).toEqual({
      alert: false,
      stop: expect.objectContaining({ until: daily.until }),
    });
    expect(store.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("ends a trial in flight, so the trial's success cannot delete the stop a later refusal kept", async () => {
    const store = fakeStopStore(dailyStop());
    const after = new Date(STOP_UNTIL.getTime() + 1_000);
    const gate = await passSendingGate(store, after, "REQUIRED");
    if (!gate.open || !gate.trialUntil) throw new Error("no trial");

    await recordSendingStop(store, rate(after));
    await endSendingStop(store, gate.trialUntil);

    expect(store.current()).toMatchObject({ until: rate(after).until });
  });

  it("alerts once, on the write that first makes the stop actionable, also when it extends a quiet rate-limit pause", async () => {
    const store = fakeStopStore();
    // Remaining time is measured from the write itself.
    const from = new Date();
    const pause = (minutes: number) => ({
      ...rate(from),
      until: new Date(from.getTime() + minutes * 60_000),
    });

    const quiet = await recordSendingStop(store, pause(1));
    const longer = await recordSendingStop(store, pause(20));
    const daily = await recordSendingStop(
      store,
      dailyStop(new Date(from.getTime() + 3_600_000)),
    );

    expect([quiet.alert, longer.alert, daily.alert]).toEqual([
      false,
      true,
      false,
    ]);
    const fresh = fakeStopStore();
    await recordSendingStop(fresh, pause(1));
    const quota = dailyStop(new Date(from.getTime() + 3_600_000));
    expect((await recordSendingStop(fresh, quota)).alert).toBe(true);
  });
});

describe("credential mail while sending is stopped", () => {
  const now = at("2026-06-16T18:00:00Z");
  const rateFor = (ms: number) => ({
    ...dailyStop(new Date(now.getTime() + ms)),
    reason: "RATE_LIMIT" as const,
  });

  it("refuses exactly while the stop has more than the credential wait (3 s) left to run", () => {
    expect(credentialMailBlocked(dailyStop(), now)).toBe(true);
    expect(credentialMailBlocked(rateFor(4_000), now)).toBe(true);
    expect(credentialMailBlocked(rateFor(3_000), now)).toBe(false);
    expect(credentialMailBlocked(dailyStop(now), now)).toBe(false);
    expect(credentialMailBlocked(null, now)).toBe(false);
    // Past the deadline the send needs the one trial: held by another sender, the request is refused.
    const held = {
      ...dailyStop(now),
      trialUntil: new Date(now.getTime() + 60_000),
    };
    expect(credentialMailBlocked(held, now)).toBe(true);
  });

  it("decides on the row it reads after the wait: a deadline extended meanwhile, or a trial taken meanwhile, keeps it closed", async () => {
    const pause = (ms: number) => ({
      reason: "RATE_LIMIT" as const,
      refusal: "rate_limit_exceeded: slow down",
      refusedAt: new Date(),
      until: new Date(Date.now() + ms),
    });
    const extended = fakeStopStore(pause(50));
    const extendedGate = await passCredentialGate(extended, async () => {
      await recordSendingStop(extended, pause(2_000));
    });
    const taken = fakeStopStore(pause(50));
    const takenGate = await passCredentialGate(taken, async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await passSendingGate(taken, new Date(), "REQUIRED");
    });

    expect(extendedGate.open).toBe(false);
    expect(takenGate.open).toBe(false);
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
