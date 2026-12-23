/**
 * @vitest-environment node
 */

/**
 * The invitation bell is addressed to an account id. An email (or any other
 * non-id) is refused before the bell policy reads `User.id`, so a mocked
 * transaction fails as loudly as Postgres does; no account rings nobody.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockTrigger = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/novu/service", async () => ({
  ...(await vi.importActual<typeof import("@/lib/novu/service")>(
    "@/lib/novu/service",
  )),
  triggerWorkflow: (...a: unknown[]) => mockTrigger(...a),
}));

import { notifyOrgInviteSent } from "@/lib/novu/org-workflows";
import type { TriggerOptions } from "@/lib/novu";

const invite = {
  inviterName: "Priya",
  orgName: "Acme",
  role: "Learner",
  inviteUrl: "https://app.test/organizations/invite/tok",
  expiresAt: "2027-01-05T00:00:00.000Z",
};
// A real option the notifier must pass through to the trigger unchanged.
const opts: TriggerOptions = { deferAttempt: true };

beforeEach(() => {
  mockTrigger.mockReset();
  mockTrigger.mockResolvedValue({ success: true });
});

describe("notifyOrgInviteSent's recipient", () => {
  it("refuses an email before any read", async () => {
    await expect(
      notifyOrgInviteSent("asha@learner.test", invite, opts),
    ).rejects.toThrow(/account id/);
    expect(mockTrigger).not.toHaveBeenCalled();
  });

  it("rings nobody for an invitee without an account", async () => {
    await expect(notifyOrgInviteSent(null, invite, opts)).resolves.toEqual([]);
    expect(mockTrigger).not.toHaveBeenCalled();
  });

  it("rings the account it is given", async () => {
    const id = "0193e4a1-7c2b-7d3e-8f40-123456789abc";
    await notifyOrgInviteSent(id, invite, opts);
    expect(mockTrigger).toHaveBeenCalledWith(
      "org-invite-sent",
      id,
      expect.objectContaining({ orgName: "Acme" }),
      undefined,
      opts,
    );
  });
});
