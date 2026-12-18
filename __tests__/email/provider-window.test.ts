/** @jest-environment node */
import {
  providerWindowRefusal,
  stampFirstAttempt,
  PROVIDER_WINDOW_EXPIRED,
} from "@/lib/retry/provider-window";
import {
  emailBacklogNote,
  emailReplayRefusal,
} from "@/lib/email/replay-policy";

const HOUR = 3_600_000;
const now = new Date("2026-11-06T00:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * HOUR);
const row = {
  recipient: "user@example.com",
  status: "DEAD_LETTER",
  emailType: "PAYMENT_SUCCESS",
  lastError: "provider unavailable",
  resendId: null,
  sentAt: null,
  firstAttemptAt: hoursAgo(1),
};

describe("providerWindowRefusal", () => {
  it("always allows a row the provider never saw, at any age", () => {
    expect(providerWindowRefusal(null, now)).toBeNull();
    expect(emailReplayRefusal({ ...row, firstAttemptAt: null }, now)).toBe(
      null,
    );
  });

  it("allows replay under the same key inside 23 hours of the first attempt", () => {
    expect(providerWindowRefusal(hoursAgo(1), now)).toBeNull();
    expect(providerWindowRefusal(hoursAgo(22.9), now)).toBeNull();
    expect(emailReplayRefusal(row, now)).toBeNull();
  });

  it("refuses at 23 hours, keeping an hour inside the provider's 24 h key lifetime", () => {
    expect(providerWindowRefusal(hoursAgo(23), now)).toBe(
      PROVIDER_WINDOW_EXPIRED,
    );
    expect(providerWindowRefusal(hoursAgo(48), now)).toBe(
      PROVIDER_WINDOW_EXPIRED,
    );
    expect(
      emailReplayRefusal({ ...row, firstAttemptAt: hoursAgo(23) }, now),
    ).toBe("provider_review");
  });
});

describe("stampFirstAttempt", () => {
  it("writes only while the anchor is unset, and says whether this call set it", async () => {
    const updateMany = jest
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    await expect(stampFirstAttempt({ updateMany }, "row-1", now)).resolves.toBe(
      true,
    );
    await expect(stampFirstAttempt({ updateMany }, "row-1", now)).resolves.toBe(
      false,
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "row-1", firstAttemptAt: null },
      data: { firstAttemptAt: now },
    });
  });
});

describe("emailReplayRefusal", () => {
  it.each([
    ["credential", { emailType: "PASSWORD_RESET" }],
    ["pre_launch_hold", { lastError: "held:pre-launch" }],
    ["already_accepted", { resendId: "provider-receipt" }],
    ["already_accepted", { sentAt: hoursAgo(2) }],
    ["recipient_policy", { lastError: "policy:preference_changed" }],
    ["recipient_policy", { lastError: "suppressed:COMPLAINT" }],
    ["recipient_policy", { recipient: "erased:0123456789abcdef" }],
    [
      "provider_review",
      {
        lastError: "review:provider_acceptance_unknown",
        firstAttemptAt: hoursAgo(30),
      },
    ],
    ["not_dead_letter", { status: "PENDING" }],
    [
      "not_dead_letter",
      { status: "RETRY", lastError: "quota:daily_quota_exceeded: reached" },
    ],
  ])("keeps %s messages outside generic replay", (reason, changes) => {
    expect(emailReplayRefusal({ ...row, ...changes }, now)).toBe(reason);
  });
});

describe("emailBacklogNote", () => {
  const held = {
    ...row,
    status: "RETRY",
    lastError: "quota:daily_quota_exceeded: reached",
    nextRetryAt: new Date(now.getTime() + HOUR),
  };

  it("names a quota hold in plain words while its retry time is ahead, and offers no failure to act on", () => {
    expect(emailBacklogNote(held, now)).toBe(
      "Waiting for the sending quota to reset; it sends then.",
    );
    expect(emailReplayRefusal(held, now)).toBe("not_dead_letter");
  });

  it("drops the quota note once the retry time has passed", () => {
    expect(emailBacklogNote({ ...held, nextRetryAt: hoursAgo(1) }, now)).toBe(
      null,
    );
  });

  it("explains a refused dead letter and says nothing for a replayable one", () => {
    const dead = { ...row, nextRetryAt: null };
    expect(
      emailBacklogNote({ ...dead, emailType: "PASSWORD_RESET" }, now),
    ).toMatch(/fresh verification/);
    expect(emailBacklogNote(dead, now)).toBeNull();
  });
});
