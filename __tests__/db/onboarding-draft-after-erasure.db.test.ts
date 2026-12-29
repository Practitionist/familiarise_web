/**
 * @vitest-environment node
 *
 * An autosave still in flight when the account is erased leaves no answers behind.
 */
import { expect, it, vi } from "vitest";

const mockUser = vi.hoisted(() => ({ id: "" }));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => ({ user: mockUser }),
}));
vi.mock("../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../lib/rate-limit")>(
    "../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));

import { saveOnboardingDraftAction } from "../../actions/onboarding-draft.action";
import prisma from "../../lib/prisma";
import { seedUser } from "./seed";

const save = () =>
  saveOnboardingDraftAction({
    path: "LEARNER",
    currentStep: 0,
    payload: { name: "Asha" },
    baseVersion: 0,
  });

it("saves a first draft for a live account, and none once it is erased", async () => {
  const live = await seedUser();
  mockUser.id = live.userId;
  expect(await save()).toEqual({ success: true, version: 1 });

  const erased = await seedUser();
  await prisma.user.update({
    where: { id: erased.userId },
    data: { erasedAt: new Date() },
  });
  mockUser.id = erased.userId;
  expect(await save()).toMatchObject({ success: false });
  expect(
    await prisma.onboardingDraft.count({ where: { userId: erased.userId } }),
  ).toBe(0);
});
