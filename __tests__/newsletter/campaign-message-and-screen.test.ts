/**
 * @vitest-environment node
 */

/**
 * Campaign mail replies to the support mailbox and carries the one-click
 * unsubscribe, and a queued recipient is skipped at send time when it is no
 * longer subscribed, has no live consent, is suppressed or is held pre-launch.
 */

import { afterEach, describe, expect, it } from "vitest";
import { SUPPORT_EMAIL } from "@/lib/company";
import { SENDERS } from "@/lib/email/config";
import { HELD_PRE_LAUNCH } from "@/lib/email/held";
import { campaignMessage } from "@/lib/newsletter/campaign-message";
import { campaignSkipReason } from "@/lib/newsletter/campaign-send";

const campaign = {
  subject: "Launch",
  htmlBody: "<p>Hello</p>",
  textBody: null,
};

describe("campaign mail", () => {
  it("replies to the support mailbox and carries the RFC 8058 headers", () => {
    const message = campaignMessage("reader@example.com", campaign);

    expect(message.replyTo).toBe(SUPPORT_EMAIL);
    expect(message.from).toBe(SENDERS.newsletter);
    expect(message.to).toBe("reader@example.com");
    expect(message.headers?.["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );
    expect(message.html).toContain(
      "/api/newsletter/unsubscribe?email=reader%40example.com",
    );
  });
});

describe("campaignSkipReason", () => {
  const sendable = {
    email: "reader@familiarisenow.com",
    memberStatus: "SUBSCRIBED" as const,
    consentLive: true,
    suppression: undefined,
  };
  const before = {
    EMAIL_DELIVERY_MODE: process.env.EMAIL_DELIVERY_MODE,
    EMAIL_ALLOWLIST: process.env.EMAIL_ALLOWLIST,
  };
  afterEach(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("sends to a subscribed member with live consent", () => {
    expect(campaignSkipReason(sendable)).toBeNull();
  });

  it.each([
    [{ memberStatus: "UNSUBSCRIBED" as const }, "not_subscribed:UNSUBSCRIBED"],
    [{ consentLive: false }, "no_marketing_consent"],
    [{ suppression: "COMPLAINT" as const }, "suppressed:COMPLAINT"],
  ])("skips %o as %s", (change, reason) => {
    expect(campaignSkipReason({ ...sendable, ...change })).toBe(reason);
  });

  it("holds an address outside the pre-launch allowlist", () => {
    process.env.EMAIL_DELIVERY_MODE = "allowlist";
    process.env.EMAIL_ALLOWLIST = "";

    expect(campaignSkipReason(sendable)).toBeNull();
    expect(
      campaignSkipReason({ ...sendable, email: "reader@example.com" }),
    ).toBe(HELD_PRE_LAUNCH);
  });
});
