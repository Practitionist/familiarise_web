/**
 * @vitest-environment node
 */

/** A new member is told what they joined and sent to the page they can leave from. */

import { beforeEach, expect, it, vi } from "vitest";

const { bell, email } = vi.hoisted(() => ({ bell: vi.fn(), email: vi.fn() }));
vi.mock("@/lib/novu/service", () => ({ notifyAccountSecurityNotice: bell }));
vi.mock("@/lib/email", () => ({ stageOrgWelcomeEmail: email }));
vi.mock("@/lib/url", () => ({ getAppUrl: () => "https://app.test" }));

import type { Tx } from "@/lib/prisma";
import { stageJoinedNoticesTx } from "@/lib/enterprise/joined-notice";

beforeEach(() => {
  bell.mockReset().mockResolvedValue([]);
  email.mockReset().mockResolvedValue(null);
});

it.each([
  ["MEMBER", "LEARNER", "my-program"],
  ["MEMBER", "EXPERT", "compensation"],
  ["MANAGER", null, "members"],
  ["OWNER", null, "settings/owners"],
  ["MAINTAINER", null, "settings/owners"],
  ["MAINTAINER", "LEARNER", "my-program"],
] as const)("%s with %s leaves from %s", async (role, persona, page) => {
  await stageJoinedNoticesTx({} as Tx, {
    userId: "u-1",
    orgMembershipId: "m-1",
    organizationId: "org-1",
    orgName: "Acme",
    role,
    persona,
    joinedBy: "invitation-1",
  });

  const base = "https://app.test/dashboard/organization/org-1";
  expect(bell).toHaveBeenCalledWith(
    "u-1",
    expect.objectContaining({
      kind: "ORGANIZATION_JOINED",
      message: expect.stringContaining("You joined Acme as "),
      dashboardUrl: `${base}/home`,
    }),
    "org-joined:invitation-1",
    { tx: {} },
  );
  expect(email).toHaveBeenCalledWith(
    expect.objectContaining({ orgName: "Acme", leaveUrl: `${base}/${page}` }),
    {},
  );
});
