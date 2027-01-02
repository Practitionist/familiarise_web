/**
 * @vitest-environment node
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  admissionHolds,
  credentialMailBlocked,
  passCredentialGate,
  passSendingGate,
  readSendingStopView,
  recordSendingStop,
  stopDeadline,
  TRIAL_LEASE_MS,
} from "@/lib/email/sending-stop";
import { noteSendQuota } from "@/lib/email/sending-quota";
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

    const later = new Date(trialUntil.getTime() + 1);
    await noteSendQuota(store, null, { accepted: 1, trialUntil: later });
    await noteSendQuota(store, null, { accepted: 0, trialUntil });
    expect(store.current()).not.toBeNull();
    await noteSendQuota(store, null, { accepted: 1, trialUntil });
    expect(store.current()).toBeNull();
  });
});

describe("admissionHolds", () => {
  it("admits an ordinary send only with no stop, and a trial only while its lease is live on the database clock", async () => {
    const after = STOP_UNTIL.getTime() + 1_000;
    const clock = { now: after };
    const store = fakeStopStore(dailyStop(), {}, () => clock.now);
    const gate = await passSendingGate(store, new Date(after), "REQUIRED");
    const trialUntil = gate.open ? gate.trialUntil : null;

    expect(trialUntil).not.toBeNull();
    const mail = { tier: "REQUIRED" as const, count: 1 };
    expect(await admissionHolds(store, trialUntil, mail)).toBe(true);
    expect(await admissionHolds(store, null, mail)).toBe(false);
    clock.now = after + TRIAL_LEASE_MS;
    expect(await admissionHolds(store, trialUntil, mail)).toBe(false);
    expect(await admissionHolds(fakeStopStore(), null, mail)).toBe(true);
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

  it("shows System health the quota, the held tiers, both limit sources and who set the plan's", async () => {
    const setAt = at("2026-12-18T09:00:00Z");
    const reader = (used: number, extra = {}) => ({
      ...fakeStopStore(null, {
        dailyUsed: used,
        dailyLimit: 100,
        dailyResetsAt: midnight,
        monthlyUsed: 1_200,
        monthlyLimit: 3_000,
        monthlyResetsAt: at("2027-01-01T00:00:00Z"),
        dailyPlanLimit: 100,
        monthlyPlanLimit: 3_000,
        planLimitSetAt: setAt,
        planLimitOpsActionId: "ops-1",
        ...extra,
      }),
      emailOutbox: { count: vi.fn().mockResolvedValue(7) },
      opsActionLog: {
        findUnique: vi.fn().mockResolvedValue({ actor: { name: "Asha" } }),
      },
    });
    expect(await readSendingStopView(reader(49), now, true)).toMatchObject({
      heldTiers: [],
      reserveOff: false,
    });
    expect(await readSendingStopView(reader(80), now, true)).toEqual({
      stop: null,
      usage: [
        { window: "daily", used: 80, limit: 100 },
        { window: "monthly", used: 1_200, limit: 3_000 },
      ],
      heldTiers: ["OPTIONAL", "CAMPAIGN"],
      waiting: 7,
      limits: [
        { window: "daily", inForce: 100, read: null, plan: 100 },
        { window: "monthly", inForce: 3_000, read: null, plan: 3_000 },
      ],
      limitsFrom: "admin",
      usageReadAt: null,
      planSetBy: { name: "Asha", at: setAt.toISOString() },
      reserveOff: false,
    });
  });

  // The warning: a real sender, and no monthly limit from either source.
  it.each<[string, Record<string, unknown>, boolean, boolean]>([
    ["no monthly limit, a key", { monthlyLimit: null }, true, true],
    ["no monthly limit, no key", { monthlyLimit: null }, false, false],
    ["a monthly limit, a key", {}, true, false],
  ])("warns that the reserve is off: %s", async (_, extra, key, warned) => {
    const reader = {
      ...fakeStopStore(null, { monthlyLimit: 3_000, ...extra }),
      emailOutbox: { count: vi.fn().mockResolvedValue(0) },
      opsActionLog: { findUnique: vi.fn() },
    };
    expect((await readSendingStopView(reader, now, key)).reserveOff).toBe(
      warned,
    );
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
    const { trialUntil } = gate;
    await noteSendQuota(store, null, { accepted: 1, trialUntil });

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
  afterEach(() => {
    vi.useRealTimers();
  });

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
    // The clock moves only in the wait, so a slow machine cannot outrun the pause.
    vi.useFakeTimers({ toFake: ["Date"] });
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
      vi.setSystemTime(Date.now() + ms);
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
